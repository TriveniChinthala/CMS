/**
 * Bulk document upload — a CSV manifest plus a ZIP of the source files.
 *
 * Design rule, identical to services/documentBulk.ts's:
 *
 *   EVERY row goes through the SAME functions the single-document paths call.
 *
 * `createDocument` creates the document (document number allocation, lifecycle
 * + first-stage resolution, denormalised columns, relational-reference
 * validation, the v1 version row) and `attachAssetToDocument` — the core
 * extracted out of routes/assets.ts's `POST /documents/:id/assets` handler —
 * attaches the file (extension allowlist, magic-byte sniff, one-asset limit,
 * duplicate fingerprinting, storage driver, byte write with compensating
 * delete, DAM pipeline, `asset.upload` audit). Neither is reimplemented here.
 *
 * The authorisation ladder is likewise the single-document POST /api/documents
 * route's own, in its own order: view-only-role block, object type must exist,
 * document type must be an active content_taxonomy row, the
 * object_type_document_types pairing must be configured, and the caller's
 * content-type scope must admit BOTH the derived document content type and the
 * object type's flag. "It is bulk" is not a reason to run a weaker gate — in a
 * regulated MLR system it would simply be a hole with a different entry point.
 *
 * Per-row independence matches bulkUpdateMetadata / bulkTransition: a bad row
 * is recorded in `failed` and the loop moves on. Nothing is rolled back,
 * because each already-created document is a real, valid, audited document.
 *
 * M1 — the upload runs as an asynchronous bulk job (see the executor at the
 * end of this file): the HTTP request only validates and stores the two files
 * on disk, and a row that duplicates an existing document (same title + same
 * file hash) is skipped by default rather than silently created again.
 */

import fs from "node:fs";
import { contentTypeOfMaterial } from "./documentContentType.js";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { logger } from "../lib/logger.js";
import {
  BulkJobRejectedError,
  createJobTempDir,
  registerBulkExecutor,
  removeJobTempDir,
  withKeyedLock,
  type BulkJobResultEntry,
} from "./bulkJobs.js";
import { resolveEffectiveRoles } from "./delegation.js";
import { computeContentHashFromFile } from "./duplicate-detector.js";
import { detectFileExt } from "./uploadedFile.js";
import { logActivity } from "./analytics/activity-logger.js";
import { onDocumentEvent } from "./analytics/document-hooks.js";
import {
  extFromName,
  expectedDetectedExts,
  isExtensionAllowed,
} from "./assetStorage.js";
import {
  canRead,
  createDocument,
  getContentTypeScopeForUser,
  getUserRoleIds,
  isViewOnlyRole,
  type DocumentRow,
} from "./document.js";
import { isPriority, PRIORITIES } from "./taskPriority.js";
import { resolvePickerOptions, type PickerOption } from "./fieldPickerOptions.js";
import { canonicalCountryCode, isKnownCountryCode } from "../lib/countryCodes.js";
// The manifest is parsed with the CSV reader the terminology-rules importer
// already uses — quoted fields, escaped quotes, CRLF and a BOM are handled
// there, and a second parser would only be a second set of bugs.
import { parseCsv } from "./terminologyRules.js";
import {
  UNFILLABLE_FIELD_TYPES,
  applicableRequiredFields,
  missingRequiredFields,
  type RequiredFieldDef,
} from "./requiredFields.js";
import { fieldTypeAllowed, isProductsEnabledFor } from "./productsFeature.js";

// ---------------------------------------------------------------------------
// Ceilings
//
// Mirrors the "Hard ceiling per request" reasoning behind
// documentBulk.ts's MAX_BULK_DOCUMENTS (500), which is itself matched to the
// DAM ZIP export's cap. Bulk upload is heavier per row than a transition — it
// creates a document AND writes bytes — so it carries a second, independent
// ceiling on total UNCOMPRESSED size. That one is the zip-bomb defence: a few
// kilobytes of archive can expand to gigabytes, so extraction stops the moment
// the running total crosses the limit rather than after the damage is done.
// ---------------------------------------------------------------------------

/** Maximum manifest rows accepted in one request. */
export const MAX_BULK_UPLOAD_ROWS = 500;

/** Maximum total UNCOMPRESSED bytes across all ZIP entries: 500 MB. */
export const MAX_BULK_UPLOAD_UNCOMPRESSED_BYTES = 500 * 1024 * 1024;

/** Maximum number of entries read out of the archive. */
export const MAX_BULK_UPLOAD_ZIP_ENTRIES = 2000;

// ---------------------------------------------------------------------------
// ZIP extraction
// ---------------------------------------------------------------------------

export class BulkUploadRejectedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = "BulkUploadRejectedError";
  }
}

/**
 * Why yauzl, and why nothing else in this repo could do it: `archiver` (the one
 * zip dependency already here) only WRITES archives. yauzl is the
 * long-maintained counterpart that reads them, and — decisively for untrusted
 * input — it never touches the filesystem itself. It hands back an entry name
 * and a read stream and leaves every path decision to the caller, so there is
 * no library-internal extract-to-disk step that could be tricked into writing
 * outside a target directory. (adm-zip, the obvious alternative, does own that
 * step, and has a history of zip-slip CVEs in exactly that code.)
 *
 * Nothing here is ever written to disk under an archive-supplied name in any
 * case: entries are matched to manifest rows by BASENAME ONLY, and a row's
 * file is decompressed to a scratch path built from its manifest row number. The real file path an accepted file lands at is computed by
 * assetStorage's `relativeAssetPath(tenantId, documentId, assetId, ext)` from
 * database ids, so an attacker controls no component of it.
 */

/** True for an entry name that must never be trusted as a path. */
export function isUnsafeZipEntryName(rawName: string): boolean {
  // Normalise separators first: a Windows-authored archive can legitimately
  // carry backslashes, and `../` smuggled as `..\` must not slip past.
  const name = rawName.replace(/\\/g, "/");
  if (name === "") return true;
  // Absolute paths, drive letters and UNC paths.
  if (name.startsWith("/")) return true;
  if (/^[a-zA-Z]:/.test(name)) return true;
  // Any traversal segment, anywhere in the path — not just a leading one.
  if (name.split("/").some((seg) => seg === "..")) return true;
  // NUL and other control characters: a truncation trick against anything
  // downstream that hands the name to a C-string API.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(name)) return true;
  return false;
}

export interface ArchiveIndex {
  /** basename -> the archive entry (nothing decompressed yet). */
  entries: Map<string, yauzl.Entry>;
  /** Basenames that appeared more than once; ambiguous, so unusable. */
  duplicateBasenames: Set<string>;
  /** Sum of the entries' declared uncompressed sizes (yauzl verifies each). */
  totalUncompressedBytes: number;
  /** Decompress one entry (by basename) to `destPath`. */
  extractTo(basename: string, destPath: string): Promise<number>;
  /** Decompress one entry (by basename) into memory — small files only. */
  readBuffer(basename: string): Promise<Buffer>;
  close(): void;
}

/**
 * Index `archive` — a ZIP on disk (path) or in memory (Buffer) — by basename,
 * WITHOUT decompressing anything: only the central directory is read, so this
 * is cheap enough to run inside the upload request as its "is this a usable
 * ZIP within limits" check, and again in the job. Each row's file is then
 * decompressed on demand, straight to disk (extractTo), so a 500 MB archive is
 * never held in memory.
 *
 * ZIP-SLIP POSTURE. An entry name that tries to escape — `../`, an absolute
 * path, a drive letter, a UNC path, a NUL-truncation trick — fails the WHOLE
 * upload. It is not sanitised into something writable and the rest of the
 * archive is not processed: an archive carrying a traversal path is hostile,
 * not a typo, and half-importing a hostile archive is a courtesy it has not
 * earned. Nothing is created, so nothing has to be undone.
 *
 * Entry names are read RAW (`decodeStrings: false`) on purpose. With yauzl's
 * own decoding on, its internal validateFileName rejects such an entry by
 * emitting a generic Error that tears down the whole read — which is safe, but
 * leaves us unable to say WHICH entry was hostile, and makes the guard that
 * actually matters here untestable. Reading raw puts the decision in this
 * function, where isUnsafeZipEntryName is strictly stricter than yauzl's check
 * (it also catches control characters and normalises `..\` before looking).
 * Names are decoded as UTF-8, which is what every modern archiver writes.
 *
 * Even a name that passes is never used as a path: only its BASENAME is kept,
 * for matching manifest rows. Extracted bytes land at a path the caller builds
 * from the manifest row number, and the stored asset's path comes from
 * assetStorage.relativeAssetPath(tenantId, documentId, assetId, ext), built
 * from database ids, so no component of either is attacker-controlled.
 *
 * ZIP-BOMB POSTURE. The declared uncompressed sizes are summed against
 * MAX_BULK_UPLOAD_UNCOMPRESSED_BYTES before anything is decompressed, and
 * yauzl's validateEntrySizes (on by default) fails a stream whose real size
 * differs from its declared one — extractTo additionally stops the moment an
 * entry produces more bytes than it declared. A lying header cannot get past.
 *
 * A basename occurring twice is recorded as ambiguous and dropped: guessing
 * which of two same-named files a row meant is exactly the kind of quiet wrong
 * answer this system must not produce.
 */
export function openArchive(archive: Buffer | string): Promise<ArchiveIndex> {
  return new Promise<ArchiveIndex>((resolve, reject) => {
    const entries = new Map<string, yauzl.Entry>();
    const duplicateBasenames = new Set<string>();
    let totalUncompressedBytes = 0;
    let entryCount = 0;
    let settled = false;
    let zipRef: yauzl.ZipFile | null = null;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      try { zipRef?.close(); } catch { /* already closed */ }
      reject(err);
    };

    const onOpen = (err: Error | null, zip?: yauzl.ZipFile): void => {
      if (err || !zip) {
        fail(new BulkUploadRejectedError("invalid_archive", "The uploaded archive is not a readable ZIP file."));
        return;
      }
      zipRef = zip;
      zip.on("error", (e: Error) => fail(
        e instanceof BulkUploadRejectedError
          ? e
          : new BulkUploadRejectedError("invalid_archive", `The uploaded archive is not a readable ZIP file (${e.message}).`),
      ));
      zip.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          entries,
          duplicateBasenames,
          totalUncompressedBytes,
          extractTo: (basename, destPath) => extractEntry(zip, entries.get(basename), basename, destPath),
          readBuffer: async (basename) => {
            const chunks: Buffer[] = [];
            await pipeEntry(zip, entries.get(basename), basename, new Writable({
              write(chunk: Buffer, _enc, cb) { chunks.push(chunk); cb(); },
            }));
            return Buffer.concat(chunks);
          },
          close: () => { try { zip.close(); } catch { /* already closed */ } },
        });
      });

      zip.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount += 1;
        if (entryCount > MAX_BULK_UPLOAD_ZIP_ENTRIES) {
          fail(new BulkUploadRejectedError(
            "archive_too_many_entries",
            `The archive contains more than ${MAX_BULK_UPLOAD_ZIP_ENTRIES} entries.`,
          ));
          return;
        }

        // decodeStrings:false hands back the raw bytes; @types/yauzl types the
        // field as string because it describes the decoding default.
        const rawName = Buffer.isBuffer(entry.fileName)
          ? (entry.fileName as Buffer).toString("utf8")
          : String(entry.fileName);

        // Directory entry (yauzl's documented convention).
        if (rawName.endsWith("/")) { zip.readEntry(); return; }

        if (isUnsafeZipEntryName(rawName)) {
          fail(new BulkUploadRejectedError(
            "unsafe_archive_entry",
            `The archive contains an entry with an unsafe path: "${rawName}". `
            + "Archive entries must be plain file names, not paths that escape the archive.",
          ));
          return;
        }

        // Only the BASENAME is ever used — path components are discarded, never
        // joined onto anything.
        const base = path.posix.basename(rawName.replace(/\\/g, "/"));
        if (base === "" || base === "." || base === "..") {
          fail(new BulkUploadRejectedError(
            "unsafe_archive_entry",
            `The archive contains an entry with an unusable name: "${rawName}".`,
          ));
          return;
        }

        totalUncompressedBytes += Number(entry.uncompressedSize ?? 0);
        if (totalUncompressedBytes > MAX_BULK_UPLOAD_UNCOMPRESSED_BYTES) {
          fail(new BulkUploadRejectedError(
            "archive_too_large",
            `The archive expands to more than ${Math.floor(MAX_BULK_UPLOAD_UNCOMPRESSED_BYTES / (1024 * 1024))} MB.`,
          ));
          return;
        }

        if (entries.has(base)) duplicateBasenames.add(base);
        else entries.set(base, entry);
        zip.readEntry();
      });

      zip.readEntry();
    };

    // lazyEntries so each entry is pulled explicitly — required to be able to
    // stop reading the moment a ceiling is crossed; autoClose off so entries can
    // be opened later, row by row.
    const options = { lazyEntries: true, decodeStrings: false, autoClose: false };
    if (typeof archive === "string") yauzl.open(archive, options, onOpen);
    else yauzl.fromBuffer(archive, options, onOpen);
  });
}

/**
 * Pipe one indexed entry's decompressed bytes into `sink`, failing the moment
 * the entry produces more than it declared. Back-pressure is honoured, so
 * writing to disk never buffers a large file in memory.
 */
async function pipeEntry(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry | undefined,
  base: string,
  sink: NodeJS.WritableStream,
): Promise<number> {
  if (!entry) throw new Error(`"${base}" is not in the archive`);
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (err, s) => {
      if (err || !s) reject(new BulkUploadRejectedError("invalid_archive", `Could not read "${base}" from the archive.`));
      else resolve(s);
    });
  });
  const declared = Number(entry.uncompressedSize ?? 0);
  let bytes = 0;
  const bounded = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > declared) {
        cb(new BulkUploadRejectedError(
          "archive_too_large",
          `"${base}" expands to more than the size its archive entry declares.`,
        ));
        return;
      }
      cb(null, chunk);
    },
  });
  await pipeline(stream, bounded, sink);
  return bytes;
}

/** Decompress one indexed entry to `destPath` (removed again on failure). */
async function extractEntry(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry | undefined,
  base: string,
  destPath: string,
): Promise<number> {
  try {
    return await pipeEntry(zip, entry, base, fs.createWriteStream(destPath, { mode: 0o600 }));
  } catch (e) {
    await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
    throw e;
  }
}

export interface ExtractedArchive {
  /** basename -> bytes. */
  files: Map<string, Buffer>;
  /** Basenames that appeared more than once; ambiguous, so unusable. */
  duplicateBasenames: Set<string>;
  totalUncompressedBytes: number;
}

/**
 * Decompress a whole (small) archive into memory, keyed by basename, with the
 * same zip-slip / size / ambiguity rules as openArchive. The upload itself no
 * longer uses this (it extracts one row's file at a time to disk); it remains
 * for callers that inspect a ZIP they produced, e.g. the export tests.
 */
export async function extractArchive(archive: Buffer | string): Promise<ExtractedArchive> {
  const index = await openArchive(archive);
  try {
    const files = new Map<string, Buffer>();
    for (const base of index.entries.keys()) files.set(base, await index.readBuffer(base));
    return { files, duplicateBasenames: index.duplicateBasenames, totalUncompressedBytes: index.totalUncompressedBytes };
  } finally {
    index.close();
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface ManifestRow {
  /** 1-based line number in the CSV, header included, for error reporting. */
  row: number;
  title: string;
  objectType: string;
  documentType: string;
  filename: string;
  lifecycleId: string;
  division: string;
  priority: string;
  /**
   * Optional document-metadata cells, keyed by their manifest column name
   * (`brand`, `country`, … or `field:<slug>`). Only non-empty cells are kept.
   * They populate the document's dynamic `data` payload — the same payload the
   * single-document wizard submits — see resolveMetadataCells.
   */
  metadata: Record<string, string>;
  /** Non-empty cells under a header this manifest format does not know. */
  unknownColumns: string[];
}

const REQUIRED_COLUMNS = ["title", "object_type", "document_type", "filename"] as const;
export const OPTIONAL_COLUMNS = ["lifecycle_id", "division", "priority"] as const;

/**
 * Optional metadata columns (Veeva "Uploading Multiple Documents" parity: the
 * fields a single-document create fills in, settable per row).
 *
 * Each friendly column maps to the FIELD TYPES that can carry it on an object
 * type. The value lands in `data[<that field's slug>]`, exactly where the
 * wizard puts it, so createDocument's own deriveDenormCols +
 * validateDocumentRelationalData (brand ↔ molecule ↔ therapy-area consistency)
 * run on it unchanged. A column whose object type has no such field — or more
 * than one — fails the ROW rather than being silently dropped or guessed.
 *
 * Any other field of the object type can be addressed as `field:<slug>`.
 */
export const METADATA_COLUMN_FIELD_TYPES: Record<string, readonly string[]> = {
  brand: ["brand_picker"],
  molecule: ["molecule_picker"],
  therapy_area: ["therapy_area_picker", "therapy_area_multi_picker"],
  country: ["country_picker", "country_multi_picker"],
  indication: ["indication_picker"],
  language: ["language_picker"],
  // Optional; the cell is a product code, looked up within the row's brand.
  product: ["product_picker"],
};
const METADATA_COLUMNS = Object.keys(METADATA_COLUMN_FIELD_TYPES);
export const FIELD_COLUMN_PREFIX = "field:";

export const MANIFEST_COLUMNS = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS, ...METADATA_COLUMNS];

/**
 * A header cell as the parser addresses it: trimmed, lower-case, and without
 * the trailing `*` the downloadable template uses to mark a required column
 * (M2) — so a filled-in template uploads as-is.
 */
export function normaliseHeader(cell: string): string {
  return cell.trim().replace(/\s*\*+$/, "").toLowerCase();
}

function isKnownColumn(header: string): boolean {
  return (MANIFEST_COLUMNS as string[]).includes(header)
    || (header.startsWith(FIELD_COLUMN_PREFIX) && header.length > FIELD_COLUMN_PREFIX.length);
}

/**
 * Parse the manifest into rows, addressed by HEADER NAME rather than column
 * position — a CSV author reorders columns, and binding to position would
 * silently import titles as filenames.
 */
export function parseManifest(csv: string): ManifestRow[] {
  const rows = parseCsv(csv);
  if (rows.length === 0) {
    throw new BulkUploadRejectedError("empty_manifest", "The manifest CSV is empty.");
  }
  const header = rows[0]!.map(normaliseHeader);
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) {
    throw new BulkUploadRejectedError(
      "missing_columns",
      `The manifest is missing required column(s): ${missing.join(", ")}. `
      + `Expected a header row with: ${MANIFEST_COLUMNS.join(", ")}.`,
    );
  }
  const at = (cells: string[], column: string): string => {
    const i = header.indexOf(column);
    return i === -1 ? "" : (cells[i] ?? "").trim();
  };

  const body = rows.slice(1);
  if (body.length > MAX_BULK_UPLOAD_ROWS) {
    throw new BulkUploadRejectedError(
      "too_many_rows",
      `Upload at most ${MAX_BULK_UPLOAD_ROWS} documents at a time (the manifest has ${body.length}).`,
    );
  }
  // Metadata headers present in this manifest (friendly names + field:<slug>),
  // and headers nobody recognises. The latter are NEVER silently dropped: a
  // row carrying a value under one fails with a reason naming the column, so a
  // typo such as "brnad" cannot quietly create documents without their brand.
  const metadataHeaders = header.filter((h) =>
    METADATA_COLUMNS.includes(h) || (h.startsWith(FIELD_COLUMN_PREFIX) && h.length > FIELD_COLUMN_PREFIX.length));
  const unknownHeaders = header.filter((h) => h !== "" && !isKnownColumn(h));

  return body.map((cells, i) => {
    const metadata: Record<string, string> = {};
    for (const h of metadataHeaders) {
      const v = at(cells, h);
      if (v !== "") metadata[h] = v;
    }
    return {
      row: i + 2, // +1 for the header, +1 to be 1-based
      title: at(cells, "title"),
      objectType: at(cells, "object_type"),
      documentType: at(cells, "document_type"),
      filename: at(cells, "filename"),
      lifecycleId: at(cells, "lifecycle_id"),
      division: at(cells, "division"),
      priority: at(cells, "priority"),
      metadata,
      unknownColumns: unknownHeaders.filter((h) => at(cells, h) !== ""),
    };
  });
}

// ---------------------------------------------------------------------------
// Metadata cells -> the dynamic `data` payload
// ---------------------------------------------------------------------------

export interface FieldDefinitionRow {
  slug: string;
  name: string;
  field_type: string;
  config_json: string | null;
}


/** Field types whose value is an ARRAY in `data` (multi-select pickers). */
export const MULTI_VALUE_FIELD_TYPES: ReadonlySet<string> = new Set([
  "multi_select", "therapy_area_multi_picker", "country_multi_picker",
  "language_picker", "indication_picker", "sku_picker",
]);

/** Field types whose options come from resolvePickerOptions. */
export const PICKER_FIELD_TYPES: ReadonlySet<string> = new Set([
  "brand_picker", "molecule_picker", "therapy_area_picker", "therapy_area_multi_picker",
  "country_picker", "country_multi_picker", "language_picker", "indication_picker",
  "sku_picker", "single_select", "multi_select", "user_picker", "role_picker",
  "audience_picker", "channel_picker",
]);

/**
 * A Product cell names a product CODE, which is unique only within a brand. It is resolved after the row's other cells,
 * among the active products of the row's brand.
 */
async function resolveProductCell(
  tdb: TenantDb,
  column: string,
  field: FieldDefinitionRow,
  cell: string,
  brandId: number | null,
): Promise<{ ok: true; value: number } | MetadataFailure> {
  if (brandId == null) {
    return { ok: false, reason: `column "${column}": a product is looked up within the brand — fill the brand column too` };
  }
  const rows = await tdb.all<{ id: number; code: string; name: string; sku_variant: string | null }>(
    "SELECT id, code, name, sku_variant FROM products WHERE brand_id = ? AND status = 'active' ORDER BY name, code",
    [brandId],
  );
  const hit = rows.find((r) => r.code.toLowerCase() === cell.trim().toLowerCase());
  if (!hit) {
    return {
      ok: false,
      reason: `column "${column}": "${cell}" is not the code of an active ${field.name} of this brand — valid values: `
        + listValues(rows.map((r) => r.code)),
    };
  }
  return { ok: true, value: Number(hit.id) };
}

/** Cells of multi-value fields separate their values with `;` or `|`. */
export const MULTI_VALUE_SEPARATOR = /[;|]/;

function normaliseLabel(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * How many valid values (or ambiguous candidates) a row's failure reason
 * lists before it says "… and N more". The full lists are served by
 * GET /api/documents/bulk/upload/valid-values (M2).
 */
export const MAX_LISTED_VALUES = 15;

/** `"A", "B", "C" … and 12 more` — the capped list a failure reason carries. */
export function listValues(values: string[], cap = MAX_LISTED_VALUES): string {
  const unique = Array.from(new Set(values));
  if (unique.length === 0) return "(none configured)";
  const shown = unique.slice(0, cap).map((v) => `"${v}"`).join(", ");
  return unique.length > cap ? `${shown} … and ${unique.length - cap} more` : shown;
}

/** `"Oncology" (id 3)` — one candidate of an ambiguous match. */
function describeOption(o: PickerOption): string {
  return String(o.value) === o.label ? `"${o.label}"` : `"${o.label}" (${o.value})`;
}

type OptionMatch =
  | { ok: true; value: string | number }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "ambiguous"; candidates: PickerOption[] };

/**
 * Match one manifest value against the SAME options the wizard offers, in
 * tiers — the first tier that matches anything decides:
 *   1. the option's stored value (numeric id / code / slug);
 *   2. its display label — what the wizard shows — or, for a label carrying a
 *      bracketed code ("Atorvastatin (C10AA05)"), the text before the bracket;
 *   3. (M2) the bracketed code on its own ("C10AA05") and an SKU's code.
 * All case-insensitive and trimmed. Tiers keep every previously accepted value
 * meaning what it meant. Ambiguity inside a tier (two options with the same
 * label) is never resolved by picking — the row fails naming the candidates.
 */
function matchOption(options: PickerOption[], raw: string): OptionMatch {
  const want = normaliseLabel(raw);
  const decide = (hits: PickerOption[]): OptionMatch | null => {
    // Indication codes repeat per molecule with the same code; collapse options
    // that share a value before calling it ambiguous (the wizard does the same).
    const distinct = Array.from(new Map(hits.map((o) => [String(o.value), o])).values());
    if (distinct.length === 1) return { ok: true, value: distinct[0]!.value };
    if (distinct.length > 1) return { ok: false, reason: "ambiguous", candidates: distinct };
    return null;
  };
  const tiers: Array<(o: PickerOption) => boolean> = [
    (o) => normaliseLabel(String(o.value)) === want,
    (o) => {
      const label = normaliseLabel(o.label);
      return label === want || label.replace(/\s*\([^)]*\)$/, "") === want;
    },
    (o) => {
      const bracket = /\(([^)]*)\)$/.exec(o.label.trim())?.[1];
      const code = typeof o.extra?.code === "string" ? o.extra.code : undefined;
      return (bracket !== undefined && normaliseLabel(bracket) === want)
        || (code !== undefined && normaliseLabel(code) === want);
    },
  ];
  for (const tier of tiers) {
    const m = decide(options.filter(tier));
    if (m) return m;
  }
  return { ok: false, reason: "not_found" };
}

export interface ResolvedMetadata {
  ok: true;
  data: Record<string, unknown>;
}
export interface MetadataFailure {
  ok: false;
  reason: string;
}

/**
 * Turn a row's metadata cells into the `data` object the single-document
 * create path takes. Pure lookup + validation: nothing is written. Every
 * failure names the column and the value so the author can fix the CSV.
 *
 * Does not itself check the object type's `required` flags — that is done
 * per row by bulkUploadDocuments with the shared validator in
 * services/requiredFields.ts (Blocker 5), after this resolves the cells.
 */
export async function resolveMetadataCells(
  tdb: TenantDb,
  objectTypeId: number,
  objectTypeName: string,
  cells: Record<string, string>,
  optionCache: Map<string, PickerOption[] | null> = new Map(),
): Promise<ResolvedMetadata | MetadataFailure> {
  const entries = Object.entries(cells);
  if (entries.length === 0) return { ok: true, data: {} };

  // A Product field (product master on, services/productsFeature.ts) or not: off, a Product column names no field.
  const productsOn = await isProductsEnabledFor(tdb);
  const fields = (await tdb.all<FieldDefinitionRow>(
    `SELECT slug, name, field_type, config_json FROM field_definitions
      WHERE object_type_id = ? ORDER BY order_index ASC, id ASC`,
    [objectTypeId],
  )).filter((f) => fieldTypeAllowed(f.field_type, productsOn));
  const data: Record<string, unknown> = {};
  // Product cells wait for the brand (see resolveProductCell).
  const productCells: Array<{ column: string; field: FieldDefinitionRow; cell: string }> = [];

  for (const [column, rawCell] of entries) {
    // --- which field does this column address? ---------------------------
    let field: FieldDefinitionRow | undefined;
    if (column.startsWith(FIELD_COLUMN_PREFIX)) {
      const slug = column.slice(FIELD_COLUMN_PREFIX.length).trim();
      field = fields.find((f) => f.slug.toLowerCase() === slug.toLowerCase());
      if (!field) {
        return { ok: false, reason: `column "${column}": content type "${objectTypeName}" has no field "${slug}"` };
      }
    } else {
      const types = METADATA_COLUMN_FIELD_TYPES[column] ?? [];
      const candidates = fields.filter((f) => types.includes(f.field_type));
      if (candidates.length === 0) {
        return { ok: false, reason: `column "${column}": content type "${objectTypeName}" has no ${column.replace(/_/g, " ")} field` };
      }
      if (candidates.length > 1) {
        return {
          ok: false,
          reason: `column "${column}": content type "${objectTypeName}" has more than one ${column.replace(/_/g, " ")} field `
            + `(${candidates.map((c) => c.slug).join(", ")}) — use field:<slug> instead`,
        };
      }
      field = candidates[0];
    }
    if (!field) continue;
    if (field.slug in data) {
      return { ok: false, reason: `column "${column}": field "${field.slug}" is set by more than one column` };
    }
    if (UNFILLABLE_FIELD_TYPES.has(field.field_type)) {
      return { ok: false, reason: `column "${column}": ${field.field_type.replace(/_/g, " ")} fields cannot be set on upload` };
    }

    const cell = rawCell.trim();
    if (field.field_type === "product_picker") {
      data[field.slug] = null; // claimed: a second column for the same field fails above
      productCells.push({ column, field, cell });
      continue;
    }
    const multi = MULTI_VALUE_FIELD_TYPES.has(field.field_type);
    const parts = multi
      ? cell.split(MULTI_VALUE_SEPARATOR).map((p) => p.trim()).filter(Boolean)
      : [cell];

    // --- typed values ------------------------------------------------------
    if (PICKER_FIELD_TYPES.has(field.field_type)) {
      const cacheKey = `${field.field_type}|${field.config_json ?? ""}`;
      let options = optionCache.get(cacheKey);
      if (options === undefined) {
        let config: Record<string, unknown> = {};
        try { config = JSON.parse(field.config_json ?? "{}") ?? {}; } catch { config = {}; }
        options = await resolvePickerOptions(tdb, field.field_type, config);
        optionCache.set(cacheKey, options);
      }
      const values: Array<string | number> = [];
      const isCountry = field.field_type === "country_picker" || field.field_type === "country_multi_picker";
      for (const p of parts) {
        // M13 — a country cell in either ISO spelling ("IN" / "IND", or "UK")
        // matches the one canonical option; names still match by label.
        const m = matchOption(options ?? [], isCountry && isKnownCountryCode(p) ? canonicalCountryCode(p)! : p);
        if (!m.ok) {
          return {
            ok: false,
            reason: m.reason === "ambiguous"
              ? `column "${column}": "${p}" matches more than one ${field.name} option: `
                + `${m.candidates.slice(0, MAX_LISTED_VALUES).map(describeOption).join(", ")} — use its id or code`
              : `column "${column}": "${p}" is not an active ${field.name} option — valid values: `
                + listValues((options ?? []).map((o) => o.label)),
          };
        }
        if (!values.some((v) => String(v) === String(m.value))) values.push(m.value);
      }
      data[field.slug] = multi ? values : values[0];
      continue;
    }

    switch (field.field_type) {
      case "number": {
        const n = Number(cell);
        if (!Number.isFinite(n)) return { ok: false, reason: `column "${column}": "${cell}" is not a number` };
        data[field.slug] = n;
        break;
      }
      case "date": {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cell) || Number.isNaN(Date.parse(cell))) {
          return { ok: false, reason: `column "${column}": "${cell}" is not a date (use YYYY-MM-DD)` };
        }
        data[field.slug] = cell;
        break;
      }
      default:
        // text / long_text and any plain field the wizard renders as an input.
        data[field.slug] = cell;
    }
  }
  if (productCells.length > 0) {
    const brandField = fields.find((f) => f.field_type === "brand_picker");
    const brandRaw = brandField ? data[brandField.slug] : undefined;
    const brandId = brandRaw == null || brandRaw === "" ? null : Number(brandRaw);
    for (const p of productCells) {
      if (!p.cell) { delete data[p.field.slug]; continue; }
      const r = await resolveProductCell(tdb, p.column, p.field, p.cell, Number.isInteger(brandId) ? brandId : null);
      if (!r.ok) return r;
      data[p.field.slug] = r.value;
    }
  }
  return { ok: true, data };
}

/**
 * The manifest column an author would fill for `field`: the friendly column
 * (`brand`, `language`, …) when it addresses this field unambiguously on the
 * object type — the same rule resolveMetadataCells applies — otherwise the
 * always-unambiguous `field:<slug>`.
 */
export function manifestColumnFor(
  field: Pick<FieldDefinitionRow, "slug" | "field_type">,
  allFields: Array<Pick<FieldDefinitionRow, "field_type">>,
): string {
  for (const [column, types] of Object.entries(METADATA_COLUMN_FIELD_TYPES)) {
    if (!types.includes(field.field_type)) continue;
    if (allFields.filter((f) => types.includes(f.field_type)).length === 1) return column;
  }
  return `${FIELD_COLUMN_PREFIX}${field.slug}`;
}

/** "Missing required: Brand (column 'brand'), Language (column 'language')". */
export function describeMissingRequired(
  missing: RequiredFieldDef[],
  allFields: Array<Pick<FieldDefinitionRow, "field_type">>,
): string {
  return "Missing required: " + missing
    .map((f) => `${f.name} (column '${manifestColumnFor(f, allFields)}')`)
    .join(", ");
}

// ---------------------------------------------------------------------------
// Lookups for the fixed columns (numeric id, stored name, or the UI's label)
//
// A CSV author does not know numeric ids, so NAME is the primary path; a bare
// integer is accepted as an id because an export-then-reimport round trip
// naturally produces one. Ambiguity is never resolved by picking: two active
// object types sharing a name is a master-data problem the row must surface,
// not guess past — the reason names the candidates.
//
// M2 — every column also accepts what the UI DISPLAYS for the value where that
// differs from the stored name: the documents list's "Content Type" label
// ("Promotional" / "Non-Promotional") and the slug for object_type, the type
// code for document_type, the slug for division, a workflow's name for
// lifecycle_id, and any letter case for priority. Matching is tiered: the
// values accepted before M2 are tried first and win outright, so no manifest
// that worked before can change meaning or turn ambiguous; the UI labels are
// tried only when nothing matched, and are themselves never guessed between.
// ---------------------------------------------------------------------------

type Lookup<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "ambiguous"; candidates: T[] };

/** The first tier with any hit decides: one hit resolves, several are ambiguous. */
function tieredLookup<T>(tiers: T[][]): Lookup<T> {
  for (const hits of tiers) {
    if (hits.length === 1) return { ok: true, value: hits[0]! };
    if (hits.length > 1) return { ok: false, reason: "ambiguous", candidates: hits };
  }
  return { ok: false, reason: "not_found" };
}

/** The labels the UI shows for content_type / object types' content_type_flag. */
export const CONTENT_TYPE_FLAG_LABELS: Record<"promotional" | "non_promotional", string> = {
  promotional: "Promotional",
  non_promotional: "Non-Promotional",
};

/** "Promotional", "non-promotional", "Non Promotional", "non_promotional" → the flag. */
function flagFromLabel(raw: string): "promotional" | "non_promotional" | null {
  const k = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (k === "promotional") return "promotional";
  if (k === "nonpromotional") return "non_promotional";
  return null;
}

export interface ObjectTypeRow { id: number; name: string; slug: string; content_type_flag: string | null }
export interface TaxonomyRow { id: number; type_code: string; type_label: string; is_active: number; content_type_flag: string | null }

/**
 * An object type the caller may create documents of — the same rule
 * GET /api/object-types applies to the wizard's step 1 (CMS-73): unscoped
 * callers see all; scoped callers see unclassified types and those whose flag
 * is in their scope.
 */
export function objectTypeInScope(ot: Pick<ObjectTypeRow, "content_type_flag">, scope: string[] | null): boolean {
  return scope === null || ot.content_type_flag === null || scope.includes(ot.content_type_flag);
}

async function resolveObjectType(
  tdb: TenantDb,
  raw: string,
  scope: string[] | null,
): Promise<Lookup<ObjectTypeRow>> {
  const want = normaliseLabel(raw);
  const all = await tdb.all<ObjectTypeRow>(
    "SELECT id, name, slug, content_type_flag FROM object_types ORDER BY name ASC, id ASC",
  );
  // Tier 2 offers only what the caller's wizard would offer: an alias must not
  // become ambiguous because of — or name — a type the caller cannot create.
  const visible = all.filter((o) => objectTypeInScope(o, scope));
  const flag = flagFromLabel(raw);
  return tieredLookup([
    /^\d+$/.test(want) ? all.filter((o) => o.id === Number(want)) : [],
    all.filter((o) => normaliseLabel(o.name) === want),
    // A value that is both a slug and a content-type label is still one tier:
    // any two distinct hits are ambiguous.
    visible.filter((o) => normaliseLabel(o.slug) === want || (flag !== null && o.content_type_flag === flag)),
  ]);
}

async function resolveDocumentType(tdb: TenantDb, raw: string): Promise<Lookup<TaxonomyRow>> {
  const want = normaliseLabel(raw);
  const all = await tdb.all<TaxonomyRow>(
    "SELECT id, type_code, type_label, is_active, content_type_flag FROM content_taxonomy ORDER BY display_order ASC, id ASC",
  );
  // Label and code lookups consider ACTIVE rows only: a retired document type
  // sharing a label with a live one must not make the pair ambiguous, and an
  // inactive one is rejected a step later anyway (reached via the id).
  const active = all.filter((t) => t.is_active === 1);
  return tieredLookup([
    /^\d+$/.test(want) ? all.filter((t) => t.id === Number(want)) : [],
    active.filter((t) => normaliseLabel(t.type_label) === want),
    active.filter((t) => normaliseLabel(t.type_code) === want),
  ]);
}

export interface DivisionRow { id: number; name: string; slug: string; status: string }

async function resolveDivision(tdb: TenantDb, raw: string): Promise<Lookup<DivisionRow>> {
  const want = normaliseLabel(raw);
  const all = await tdb.all<DivisionRow>("SELECT id, name, slug, status FROM divisions ORDER BY name ASC");
  return tieredLookup([
    all.filter((d) => normaliseLabel(d.name) === want),
    all.filter((d) => normaliseLabel(d.slug) === want),
  ]);
}

export interface LifecycleRow { id: number; name: string; slug: string; version: number }

/** Active workflows of an object type — the ones the wizard's picker offers. */
export async function activeLifecycles(tdb: TenantDb, objectTypeId: number): Promise<LifecycleRow[]> {
  return tdb.all<LifecycleRow>(
    `SELECT id, name, slug, version FROM lifecycles
      WHERE object_type_id = ? AND is_active = 1 ORDER BY name ASC, version ASC, id ASC`,
    [objectTypeId],
  );
}

/** `"Default" (v1, id 3)` for a workflow candidate. */
function describeLifecycle(l: LifecycleRow): string {
  return `"${l.name}" (v${l.version}, id ${l.id})`;
}

/** Document types configured for an object type (CMS-210), active ones only. */
export async function pairedDocumentTypes(tdb: TenantDb, objectTypeId: number): Promise<TaxonomyRow[]> {
  return tdb.all<TaxonomyRow>(
    `SELECT t.id, t.type_code, t.type_label, t.is_active, t.content_type_flag
       FROM content_taxonomy t
       JOIN object_type_document_types otdt ON otdt.document_type_id = t.id
      WHERE otdt.object_type_id = ? AND t.is_active = 1
      ORDER BY t.display_order ASC, t.id ASC`,
    [objectTypeId],
  );
}

/** The object_type values a caller may use, for a "valid values" hint. */
async function validObjectTypeValues(tdb: TenantDb, scope: string[] | null): Promise<string> {
  const visible = (await tdb.all<ObjectTypeRow>(
    "SELECT id, name, slug, content_type_flag FROM object_types ORDER BY name ASC, id ASC",
  )).filter((o) => objectTypeInScope(o, scope));
  return listValues(visible.map((o) => o.name));
}

// ---------------------------------------------------------------------------
// Per-row result shapes
// ---------------------------------------------------------------------------

export interface BulkUploadFailure {
  row: number;
  title: string;
  reason: string;
}

export interface BulkUploadCreated {
  row: number;
  document_id: number;
  document_number: string;
  title: string;
  asset_id: number;
  file_name: string;
  /** Set when on_duplicate=create created this row despite a match. */
  duplicate_of?: DuplicateRef[];
  duplicate_hidden?: number;
}

/** A row skipped because it duplicates an existing document (M1). */
export interface BulkUploadSkipped {
  row: number;
  title: string;
  reason: string;
  /** Matching documents the uploader can read — named. */
  duplicate_of: DuplicateRef[];
  /** Matching documents the uploader cannot read — only counted. */
  duplicate_hidden: number;
}

export interface DuplicateRef {
  document_id: number;
  document_number: string;
}

export interface BulkUploadResult {
  created: BulkUploadCreated[];
  failed: BulkUploadFailure[];
  skipped: BulkUploadSkipped[];
}

/** One row's outcome, streamed to `onRow` as it happens (job progress). */
export type BulkUploadRowOutcome =
  | ({ outcome: "created" } & BulkUploadCreated)
  | ({ outcome: "failed" } & BulkUploadFailure)
  | ({ outcome: "skipped_duplicate" } & BulkUploadSkipped);

/** What to do with a row that duplicates an existing document. */
export type OnDuplicate = "skip" | "create";

export function parseOnDuplicate(raw: unknown): OnDuplicate | null {
  if (raw === undefined || raw === null || raw === "") return "skip";
  const v = String(raw).trim().toLowerCase();
  return v === "skip" || v === "create" ? v : null;
}

/**
 * The asset-attach step, injected rather than imported.
 *
 * The real implementation is `attachAssetToDocument` in routes/assets.ts — the
 * core extracted out of the single-file upload handler. It is injected because
 * a service importing a route module would invert this codebase's layering;
 * routes/documents-bulk.ts hands the genuine function to
 * registerBulkUploadExecutor, and the tests pass that same genuine function.
 */
export type AttachAssetFn = (
  doc: DocumentRow,
  file: AttachableFileInput,
  userId: number,
  userRoleIds: number[],
) => Promise<{ asset: { id: number; file_name: string } }>;

/** A file on disk (`path`, what the job uses) or bytes in memory (`buffer`). */
export interface AttachableFileInput {
  buffer?: Buffer;
  path?: string;
  originalname: string;
  size: number;
}

export interface BulkUploadInput {
  manifestCsv: string;
  /** The ZIP: a path on disk (the async job) or its bytes. */
  archive: Buffer | string;
  attachAsset: AttachAssetFn;
  /** Default "skip": a duplicate row is reported, not created. */
  onDuplicate?: OnDuplicate;
  /**
   * Scratch directory each row's file is decompressed into (one file at a
   * time, deleted after use). Defaults to a fresh directory under the
   * bulk-job temp root, removed when the call returns.
   */
  workDir?: string;
  /** Called once per row, in order, as soon as its outcome is known. */
  onRow?: (outcome: BulkUploadRowOutcome) => Promise<void>;
  /** The bulk job running this upload, for the batch audit entry. */
  jobId?: number | null;
  /** Written into the `document.create` audit entry, as the single route does. */
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Best-effort structured logging; omitted in tests. */
  log?: { warn: (obj: unknown, msg: string) => void };
}

/**
 * Compensating delete for a document whose file could not be attached.
 *
 * "There is no document delete" holds for the product — but this removes a row
 * created microseconds earlier in this same request that never reached a
 * workflow stage transition, has no approvals, no claims, no comments and no
 * `document.create` audit entry (that audit is written only after the asset
 * lands). document_versions and assets cascade; every non-cascading referrer
 * is necessarily empty for such a row, and audit_log has no foreign key to
 * documents, so the audit trail is untouched either way.
 *
 * It exists so a failed row can never leave an ASSETLESS document behind — an
 * MLR document with no content is not a draft, it is a defect. Best-effort: if
 * the delete itself is refused, the row is still reported as failed.
 */
async function deleteOrphanDocument(
  tdb: TenantDb,
  documentId: number,
  log?: BulkUploadInput["log"],
): Promise<void> {
  try {
    await tdb.run("DELETE FROM documents WHERE id = ?", [documentId]);
  } catch (e) {
    log?.warn(
      { documentId, err: (e as Error).message },
      "bulk upload: could not remove the document whose asset failed to attach",
    );
  }
}

// ---------------------------------------------------------------------------
// Duplicate detection (M1)
//
// A row duplicates an existing document when a non-archived document in the
// same tenant has the same title (trimmed, case-insensitive) AND an attached
// file with the same SHA-256. The hash is the one the DAM already keeps for
// every asset (asset_fingerprints.content_hash, written by the attach core),
// so nothing new is stored. Title alone or file alone is NOT a duplicate: two
// documents may legitimately share a title, and the same artwork is routinely
// reused under a different piece.
// ---------------------------------------------------------------------------

export function normaliseTitle(title: string): string {
  return title.trim().toLowerCase();
}

async function findDuplicateDocuments(
  rawDb: Db,
  tenantId: number,
  title: string,
  contentHash: string,
): Promise<DocumentRow[]> {
  return rawDb.all<DocumentRow>(
    `SELECT d.* FROM documents d
      WHERE d.tenant_id = ?
        AND COALESCE(d.is_disabled, 0) = 0
        AND LOWER(BTRIM(d.title)) = ?
        AND EXISTS (
          SELECT 1 FROM assets a
            JOIN asset_fingerprints f ON f.asset_id = a.id AND f.tenant_id = a.tenant_id
           WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id AND f.content_hash = ?)
      ORDER BY d.id`,
    [tenantId, normaliseTitle(title), contentHash],
  );
}

/** "HET-0001, HET-0002" for readable matches; a neutral line for the rest. */
function describeDuplicate(visible: DuplicateRef[], hidden: number): string {
  if (visible.length === 0) {
    return "Skipped: matches an existing document you cannot view (same title and same file).";
  }
  return `Skipped: duplicate of ${visible.map((v) => v.document_number).join(", ")} (same title and same file)`
    + (hidden > 0 ? `, and matches ${hidden} other document${hidden === 1 ? "" : "s"} you cannot view.` : ".");
}

export async function bulkUploadDocuments(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: BulkUploadInput,
): Promise<BulkUploadResult> {
  const tdb = getTenantDb(rawDb, tenantId);
  const onDuplicate: OnDuplicate = input.onDuplicate ?? "skip";

  // CMS-132, exactly as POST /api/documents does it: view-only roles (e.g.
  // Stakeholder) can browse but never author. Request-level, because it is a
  // property of the caller and not of any row.
  const creatorRoleIds = await getUserRoleIds(tdb, userId);
  if (await isViewOnlyRole(tdb, creatorRoleIds)) {
    throw new BulkUploadRejectedError("view_only_role", "Your role cannot create documents.", 403);
  }

  // Both inputs are parsed BEFORE anything is created: a malformed manifest or
  // an unreadable/oversized archive fails the whole upload, since no row of it
  // can be trusted. Only per-ROW problems degrade to per-row failures.
  const rows = parseManifest(input.manifestCsv);
  const archive = await openArchive(input.archive);
  const ownWorkDir = input.workDir ? null : await createJobTempDir("upload-");
  const workDir = input.workDir ?? ownWorkDir!;
  await fs.promises.mkdir(workDir, { recursive: true });

  try {
    return await processRows(rawDb, tenantId, userId, input, onDuplicate, tdb, creatorRoleIds, rows, archive, workDir);
  } finally {
    archive.close();
    if (ownWorkDir) await removeJobTempDir(ownWorkDir);
  }
}

async function processRows(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: BulkUploadInput,
  onDuplicate: OnDuplicate,
  tdb: TenantDb,
  creatorRoleIds: number[],
  rows: ManifestRow[],
  archive: ArchiveIndex,
  workDir: string,
): Promise<BulkUploadResult> {
  // The caller's content-type scope, resolved once — it is a property of the
  // user, and getContentTypeScopeForUser is the same call POST /api/documents
  // makes. `null` means unscoped.
  const creatorScope = await getContentTypeScopeForUser(tdb, userId);
  // Read access for naming duplicate matches: the effective roles (incl.
  // delegation) every other read check in the bulk paths uses.
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);

  const created: BulkUploadCreated[] = [];
  const failed: BulkUploadFailure[] = [];
  const skipped: BulkUploadSkipped[] = [];
  // Picker option lists are per (field type, config), not per row.
  const optionCache = new Map<string, PickerOption[] | null>();
  // Per object type: its required fields and its full field list (for the
  // column hint in the failure reason). Not per row.
  const requiredCache = new Map<number, { required: RequiredFieldDef[]; all: FieldDefinitionRow[] }>();
  // Rows of THIS manifest already created, by normalised title + file hash.
  const createdHere = new Map<string, BulkUploadCreated>();

  for (const row of rows) {
    const fail = async (reason: string): Promise<void> => {
      const f = { row: row.row, title: row.title, reason };
      failed.push(f);
      await input.onRow?.({ outcome: "failed", ...f });
    };

    if (!row.title) { await fail("title is required"); continue; }
    if (!row.objectType) { await fail("object_type is required"); continue; }
    if (!row.documentType) { await fail("document_type is required"); continue; }
    if (!row.filename) { await fail("filename is required"); continue; }

    // --- 1. Resolve the two master-data references -------------------------
    const ot = await resolveObjectType(tdb, row.objectType, creatorScope);
    if (!ot.ok) {
      await fail(ot.reason === "ambiguous"
        ? `object_type "${row.objectType}" matches more than one content type: `
          + `${ot.candidates.map((o) => `"${o.name}" (id ${o.id})`).join(", ")} — use its full name or numeric id`
        : `object_type "${row.objectType}" does not exist — valid values: ${await validObjectTypeValues(tdb, creatorScope)}`);
      continue;
    }
    const dt = await resolveDocumentType(tdb, row.documentType);
    if (!dt.ok) {
      await fail(dt.reason === "ambiguous"
        ? `document_type "${row.documentType}" matches more than one document type: `
          + `${dt.candidates.map((t) => `"${t.type_label}" (code ${t.type_code}, id ${t.id})`).join(", ")} — use its numeric id`
        : `document_type "${row.documentType}" does not exist — valid values for "${ot.value.name}": `
          + listValues((await pairedDocumentTypes(tdb, ot.value.id)).map((t) => t.type_label)));
      continue;
    }
    // Reached only via the numeric-id path; the name lookup filters on is_active.
    if (dt.value.is_active !== 1) { await fail(`document_type "${row.documentType}" is inactive`); continue; }

    // --- 2. The single-document route's own gate ladder ---------------------
    // The content type is the one of the material (object) type, never taken from the manifest or from the document
    // type: a CSV column that could set it would be a way to author promotional content onto the medical approval
    // lifecycle, and a document type must not change what the author chose.
    const objectFlag = ot.value.content_type_flag;
    const derivedContentType = contentTypeOfMaterial(objectFlag, creatorScope);

    // CMS-210: the pairing must be explicitly configured by an admin.
    const linked = await tdb.get<{ id: number }>(
      "SELECT id FROM object_type_document_types WHERE object_type_id = ? AND document_type_id = ?",
      [ot.value.id, dt.value.id],
    );
    if (!linked) {
      await fail(`document type "${dt.value.type_label}" is not configured for content type "${ot.value.name}"`);
      continue;
    }

    // CMS-73: refuse to create a document its author could not then read,
    // checked against BOTH axes so neither can be used to sidestep the gate.
    if (creatorScope !== null) {
      if (!creatorScope.includes(derivedContentType)) {
        await fail("you are not permitted to create documents of this content type");
        continue;
      }
    }

    // Optional columns, validated before anything is created.
    let lifecycleId: number | undefined;
    if (row.lifecycleId) {
      if (/^\d+$/.test(row.lifecycleId)) {
        const n = Number(row.lifecycleId);
        if (!Number.isInteger(n) || n <= 0) { await fail("lifecycle_id must be a positive integer"); continue; }
        lifecycleId = n;
      } else {
        // M2: the wizard's workflow picker shows the workflow's NAME, so that
        // (or its slug) is accepted too — among the object type's active
        // workflows only. createDocument re-validates the id either way.
        const want = normaliseLabel(row.lifecycleId);
        const workflows = await activeLifecycles(tdb, ot.value.id);
        const lc = tieredLookup([
          workflows.filter((l) => normaliseLabel(l.name) === want),
          workflows.filter((l) => normaliseLabel(l.slug) === want),
        ]);
        if (!lc.ok) {
          await fail(lc.reason === "ambiguous"
            ? `lifecycle_id "${row.lifecycleId}" matches more than one workflow: `
              + `${lc.candidates.map(describeLifecycle).join(", ")} — use its numeric id`
            : `lifecycle_id "${row.lifecycleId}" is not an active workflow of "${ot.value.name}" — valid values: `
              + listValues(workflows.map((l) => l.name)));
          continue;
        }
        lifecycleId = lc.value.id;
      }
    }
    let divisionId: number | null = null;
    if (row.division) {
      const div = await resolveDivision(tdb, row.division);
      if (!div.ok && div.reason === "ambiguous") {
        await fail(`division "${row.division}" matches more than one division: `
          + `${div.candidates.map((d) => `"${d.name}" (${d.slug})`).join(", ")} — use its exact name`);
        continue;
      }
      if (!div.ok || div.value.status !== "active") {
        const active = await tdb.all<{ name: string }>("SELECT name FROM divisions WHERE status = 'active' ORDER BY name ASC");
        await fail(`division "${row.division}" does not exist or is inactive — valid values: ${listValues(active.map((d) => d.name))}`);
        continue;
      }
      divisionId = div.value.id;
    }
    // The UI shows "High"; the stored value is "high".
    const priority = row.priority.trim().toLowerCase();
    if (priority && !isPriority(priority)) {
      await fail(`priority must be one of: ${PRIORITIES.join(", ")}`);
      continue;
    }
    // A value under a column this format does not know is never dropped on
    // the floor: the row fails and says which column, so nothing is created
    // with metadata silently missing.
    if (row.unknownColumns.length > 0) {
      await fail(
        `unknown column${row.unknownColumns.length === 1 ? "" : "s"} ${row.unknownColumns.map((c) => `"${c}"`).join(", ")} — `
        + `accepted columns are ${MANIFEST_COLUMNS.join(", ")} and field:<slug>`,
      );
      continue;
    }
    // Metadata cells -> the same `data` payload the wizard submits. Resolved
    // BEFORE createDocument so a bad value fails the row with nothing created.
    const meta = await resolveMetadataCells(tdb, ot.value.id, ot.value.name, row.metadata, optionCache);
    if (!meta.ok) { await fail(meta.reason); continue; }

    // Blocker 5: the object type's required fields, by the SAME validator the
    // single create and every edit path use. Checked here, before anything is
    // created, so the reason can name the CSV column to fill; createDocument
    // re-asserts it below (enforceRequiredFields).
    let req = requiredCache.get(ot.value.id);
    if (!req) {
      req = {
        required: await applicableRequiredFields(tdb, ot.value.id),
        all: await tdb.all<FieldDefinitionRow>(
          "SELECT slug, name, field_type, config_json FROM field_definitions WHERE object_type_id = ?",
          [ot.value.id],
        ),
      };
      requiredCache.set(ot.value.id, req);
    }
    const missingRequired = missingRequiredFields(req.required, meta.data);
    if (missingRequired.length > 0) {
      await fail(describeMissingRequired(missingRequired, req.all));
      continue;
    }

    // --- 3. The file must exist, and must be attachable, BEFORE we create ---
    // A document created without its file is an assetless orphan, so every
    // check the asset path can fail on for CONTENT reasons is run here first,
    // using the very same helpers that path uses. The row's file is
    // decompressed to the work directory (never held in memory) under a name
    // built from the row number, not from anything the archive supplied.
    const wantedBase = path.posix.basename(row.filename.replace(/\\/g, "/").trim());
    if (archive.duplicateBasenames.has(wantedBase)) {
      await fail(`the archive contains more than one file named "${wantedBase}"`);
      continue;
    }
    if (!archive.entries.has(wantedBase)) {
      await fail(`"${row.filename}" is not in the uploaded archive`);
      continue;
    }
    const declaredExt = extFromName(wantedBase);
    if (!isExtensionAllowed(declaredExt)) {
      await fail(`unsupported file type ".${declaredExt}" for "${wantedBase}"`);
      continue;
    }
    const rowFile = path.join(workDir, `row-${row.row}.${declaredExt || "bin"}`);
    try {
      let size: number;
      try {
        size = await archive.extractTo(wantedBase, rowFile);
      } catch (e) {
        await fail(`"${wantedBase}" could not be read from the archive: ${(e as Error).message}`);
        continue;
      }
      const file: AttachableFileInput = { path: rowFile, originalname: wantedBase, size };
      const expected = expectedDetectedExts(declaredExt);
      if (expected !== null) {
        const detected = await detectFileExt(file);
        if (!detected || !expected.has(detected)) {
          await fail(`"${wantedBase}" content does not match its extension (claimed .${declaredExt}, detected ${detected ?? "unknown"})`);
          continue;
        }
      }
      const contentHash = await computeContentHashFromFile(rowFile);
      const dupKey = `${normaliseTitle(row.title)}\u0000${contentHash}`;

      // Duplicate check + create + attach run under one per-(tenant, hash)
      // lock: a second upload job carrying the same file cannot slip between
      // this row's check and the fingerprint its attach records.
      await withKeyedLock(`bulk-upload:${tenantId}:${contentHash}`, async () => {
        // --- 3b. Duplicates (M1) ---------------------------------------------
        let duplicateOf: DuplicateRef[] = [];
        let duplicateHidden = 0;
        let duplicateReason: string | null = null;
        const sameManifest = createdHere.get(dupKey);
        if (sameManifest) {
          duplicateOf = [{ document_id: sameManifest.document_id, document_number: sameManifest.document_number }];
          duplicateReason = `Skipped: same title and same file as row ${sameManifest.row} of this manifest `
            + `(${sameManifest.document_number}).`;
        } else {
          for (const d of await findDuplicateDocuments(rawDb, tenantId, row.title, contentHash)) {
            if (await canRead(tdb, effectiveRoleIds, d, userId)) {
              duplicateOf.push({ document_id: d.id, document_number: d.document_number });
            } else {
              duplicateHidden += 1;
            }
          }
          if (duplicateOf.length > 0 || duplicateHidden > 0) duplicateReason = describeDuplicate(duplicateOf, duplicateHidden);
        }
        if (duplicateReason && onDuplicate === "skip") {
          const s: BulkUploadSkipped = {
            row: row.row, title: row.title, reason: duplicateReason,
            duplicate_of: duplicateOf, duplicate_hidden: duplicateHidden,
          };
          skipped.push(s);
          await input.onRow?.({ outcome: "skipped_duplicate", ...s });
          return;
        }

        // --- 4. Create the document through the real path, unchanged ----------
        let documentId: number;
        try {
          const result = await createDocument(rawDb, tenantId, userId, {
    document_type_id: null,
            objectTypeId: ot.value.id,
            title: row.title,
            // createDocument runs deriveDenormCols + validateDocumentRelationalData
            // over this, exactly as it does for the wizard's payload; a
            // RelationalReferenceValidationError lands in the catch below as a
            // per-row failure.
            data: meta.data,
            lifecycleId,
            enforceRequiredFields: true,
          });
          documentId = result.documentId;
        } catch (e) {
          await fail((e as Error).message);
          return;
        }

        // The same follow-up writes POST /api/documents makes after createDocument.
        try {
          await tdb.run(
            "UPDATE documents SET document_type_id = ?, content_type = ? WHERE id = ?",
            [dt.value.id, derivedContentType, documentId],
          );
          if (isPriority(priority)) {
            await tdb.run("UPDATE documents SET priority = ? WHERE id = ?", [priority, documentId]);
          }
          if (divisionId !== null) {
            await tdb.run("UPDATE documents SET division_id = ? WHERE id = ?", [divisionId, documentId]);
          }
        } catch (e) {
          await deleteOrphanDocument(tdb, documentId, input.log);
          await fail((e as Error).message);
          return;
        }

        const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
        if (!doc) { await fail("the created document could not be read back"); return; }

        // --- 5. Attach the file through the single-upload path's own core -----
        // The document-level gates the single-file upload route runs before this
        // point (canRead, legal hold, document lock, canWrite) are all structurally
        // satisfied here and are not re-run as theatre: the document was created by
        // THIS caller microseconds ago, sits on its lifecycle's first stage, and
        // cannot be under a legal hold placed before it existed. The one gate that
        // could still bite — the one-asset-per-document limit — lives inside the
        // attach core and runs for this path too.
        let assetId: number;
        let assetName: string;
        try {
          const attached = await input.attachAsset(doc, file, userId, creatorRoleIds);
          assetId = attached.asset.id;
          assetName = attached.asset.file_name;
        } catch (e) {
          // Only infrastructure failures can land here — every content-level
          // rejection was pre-empted above. Remove the document rather than leave
          // it with no file.
          await deleteOrphanDocument(tdb, documentId, input.log);
          await fail(`file "${wantedBase}" could not be attached: ${(e as Error).message}`);
          return;
        }

        // --- 6. The same document.create audit the single route writes --------
        // (asset.upload is written inside the attach core, so both entries exist
        // for a bulk-created document exactly as for a hand-created one.) A
        // duplicate created on request says so, naming what it duplicates.
        const createdAnyway = duplicateReason !== null;
        await writeAudit(rawDb, {
          actorId: userId,
          actorType: "user",
          action: "document.create",
          tenantId,
          module: "documents",
          entityType: "document",
          entityId: String(documentId),
          entityLabel: `${doc.document_number} — ${doc.title}`,
          targetType: "document",
          targetId: documentId,
          after: {
            document_id: doc.id,
            document_number: doc.document_number,
            title: doc.title,
            stage_id: doc.current_stage_id,
            object_type_id: doc.object_type_id,
            // Beta #9: every entry a bulk upload writes names its job.
            ...(input.jobId ? { bulk_job_id: input.jobId } : {}),
            ...(createdAnyway ? {
              duplicate_created: true,
              duplicate_of: duplicateOf.map((d) => d.document_id),
              duplicate_hidden: duplicateHidden,
            } : {}),
          },
          fieldChanges: [{ field: "document", old: null, new: `${doc.document_number} — ${doc.title}` }],
          reason: createdAnyway ? "bulk upload (duplicate created on request: on_duplicate=create)" : "bulk upload",
          source: "api",
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        }).catch(() => undefined);

        void onDocumentEvent(rawDb, tenantId, documentId, "created");
        void logActivity(rawDb, {
          tenantId,
          eventType: "document_created",
          actorUserId: userId,
          documentId,
          documentTitle: `${doc.document_number} — ${doc.title}`,
          eventData: { object_type_id: doc.object_type_id, bulk_upload: true },
        });

        const c: BulkUploadCreated = {
          row: row.row,
          document_id: documentId,
          document_number: doc.document_number,
          title: doc.title,
          asset_id: assetId,
          file_name: assetName,
          ...(createdAnyway ? { duplicate_of: duplicateOf, duplicate_hidden: duplicateHidden } : {}),
        };
        created.push(c);
        if (!createdHere.has(dupKey)) createdHere.set(dupKey, c);
        await input.onRow?.({ outcome: "created", ...c });
      });
    } finally {
      // One row's file on disk at a time.
      await fs.promises.rm(rowFile, { force: true }).catch(() => undefined);
    }
  }

  // One batch-level audit entry, mirroring bulkTransition's
  // `document.bulk_transition` summary row.
  await writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "document.bulk_upload",
    tenantId,
    module: "documents",
    targetType: input.jobId ? "bulk_job" : "document",
    targetId: input.jobId ?? null,
    after: {
      rows: rows.length,
      created: created.length,
      failed: failed.length,
      skipped_duplicates: skipped.length,
      on_duplicate: onDuplicate,
      duplicates_created: created.filter((c) => c.duplicate_of !== undefined).length,
      archive_entries: archive.entries.size,
      ...(input.jobId ? { bulk_job_id: input.jobId } : {}),
    },
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    source: "api",
  }).catch(() => undefined);

  return { created, failed, skipped };
}

// ---------------------------------------------------------------------------
// The async bulk job (M1)
//
// POST /api/documents/bulk/upload runs only the cheap checks (both files,
// sizes, manifest parses within the row cap, the ZIP's central directory is
// readable and within limits), stores the two files in a per-job scratch
// directory and answers 202 with the job. This executor then processes the
// rows with bulkUploadDocuments — unchanged per-row semantics — recording one
// outcome per manifest row as it goes. The runner deletes the scratch
// directory when the job ends (and boot recovery does for an interrupted one).
// ---------------------------------------------------------------------------

/** File names inside a job's scratch directory. */
export const BULK_UPLOAD_MANIFEST_FILE = "manifest.csv";
export const BULK_UPLOAD_ARCHIVE_FILE = "archive.zip";

/** The attach core with an explicit context (routes/assets.ts AttachContext). */
export type AttachWithContextFn = (
  ctx: {
    tenantId: number;
    tdb: TenantDb;
    userId: number;
    userRoleIds: number[];
    ipAddress: string | null;
    userAgent: string | null;
    log: { warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
    bulkJobId?: number | null;
  },
  doc: DocumentRow,
  file: AttachableFileInput,
) => Promise<{ asset: { id: number; file_name: string } }>;

/** The job-results entry for one row (bulk_jobs.results). */
export function uploadOutcomeEntry(o: BulkUploadRowOutcome): BulkJobResultEntry {
  if (o.outcome === "created") {
    return {
      document_id: o.document_id, ok: true, document_number: o.document_number,
      row: o.row, title: o.title, outcome: "created", asset_id: o.asset_id, file_name: o.file_name,
      ...(o.duplicate_of ? { note: "duplicate_created", duplicate_of: o.duplicate_of, duplicate_hidden: o.duplicate_hidden ?? 0 } : {}),
    };
  }
  if (o.outcome === "skipped_duplicate") {
    return {
      document_id: 0, ok: false, error: "skipped_duplicate", status: 409, message: o.reason,
      document_number: null, row: o.row, title: o.title, outcome: "skipped_duplicate",
      duplicate_of: o.duplicate_of, duplicate_hidden: o.duplicate_hidden,
    };
  }
  return {
    document_id: 0, ok: false, error: "row_failed", status: 400, message: o.reason,
    document_number: null, row: o.row, title: o.title, outcome: "failed",
  };
}

/**
 * Register the "upload" bulk-job executor with the genuine attach core.
 * Called once by routes/documents-bulk.ts (which may import routes/assets.ts);
 * idempotent.
 */
export function registerBulkUploadExecutor(attach: AttachWithContextFn): void {
  registerBulkExecutor<{ dir: string; onDuplicate: OnDuplicate; jobId: number | null }>("upload", {
    prepare: async (_ctx, params) => {
      const dir = typeof params._temp_dir === "string" ? params._temp_dir : "";
      const onDuplicate = parseOnDuplicate(params.on_duplicate);
      if (!onDuplicate) throw new BulkJobRejectedError("invalid_params", "on_duplicate must be skip or create.");
      for (const f of [BULK_UPLOAD_MANIFEST_FILE, BULK_UPLOAD_ARCHIVE_FILE]) {
        if (!dir || !fs.existsSync(path.join(dir, f))) {
          throw new BulkJobRejectedError("upload_files_missing", "The uploaded files are no longer available. Upload them again.");
        }
      }
      const jobId = Number(params._job_id);
      return { dir, onDuplicate, jobId: Number.isInteger(jobId) && jobId > 0 ? jobId : null };
    },
    runAll: async (ctx, p, _params, record) => {
      const manifestCsv = await fs.promises.readFile(path.join(p.dir, BULK_UPLOAD_MANIFEST_FILE), "utf8");
      const result = await bulkUploadDocuments(ctx.rawDb, ctx.tenantId, ctx.userId, {
        manifestCsv,
        archive: path.join(p.dir, BULK_UPLOAD_ARCHIVE_FILE),
        workDir: path.join(p.dir, "rows"),
        onDuplicate: p.onDuplicate,
        jobId: p.jobId,
        attachAsset: (doc, file, uid, roleIds) => attach({
          tenantId: ctx.tenantId,
          tdb: ctx.tdb,
          userId: uid,
          userRoleIds: roleIds,
          ipAddress: ctx.ipAddress ?? null,
          userAgent: ctx.userAgent ?? null,
          log: logger,
          bulkJobId: p.jobId,
        }, doc, file),
        onRow: (o) => record(uploadOutcomeEntry(o)),
        ipAddress: ctx.ipAddress ?? null,
        userAgent: ctx.userAgent ?? null,
        log: logger,
      });
      const total = result.created.length + result.failed.length + result.skipped.length;
      return {
        created: result.created.length,
        failed: result.failed.length,
        skipped_duplicates: result.skipped.length,
        on_duplicate: p.onDuplicate,
        notification_message: `Bulk upload finished: ${result.created.length} created, `
          + `${result.skipped.length} skipped as duplicate${result.skipped.length === 1 ? "" : "s"}, `
          + `${result.failed.length} failed (of ${total}).`,
      };
    },
  });
}
