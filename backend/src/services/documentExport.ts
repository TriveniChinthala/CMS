/**
 * Bulk document export (Veeva "Document Export" parity) — a ZIP of the chosen
 * artifacts for each selected document.
 *
 * This is the document-side twin of services/dam/export-engine.ts's `exportZip`
 * and deliberately reuses that build's `export_jobs` machinery rather than
 * standing up a parallel one: the request creates an export_jobs row
 * (export_type = 'document_zip'), the worker runs in the background, and the
 * client polls status then downloads. The runner glue lives in export-engine.ts
 * next to its siblings; this module holds only the document-specific bundling.
 *
 * ARTIFACTS
 *   viewable     — exactly what GET /api/assets/:id/file serves (the viewer's
 *                  file): watermarked for approved documents, the PDF
 *                  rendition for converted Office files, else the original.
 *                  Exception: a captured web page exports its PDF (for MLR)
 *                  while the viewer shows its HTML.
 *   source       — the original bytes through the SAME gates ?variant=original
 *                  runs (approved: watermarked only; designer-only: own
 *                  uploads only; restrict_source_download: creator, uploader
 *                  or an approved source-download request).
 *   metadata.csv — one row per document (the existing export's columns).
 *   audit trail  — the document's Audit tab entries, as CSV and/or PDF, per
 *                  document or in one combined file.
 *   versions     — "latest" (the newest version of the most recent asset
 *                  family) or "all" (every asset version, plus versions.csv
 *                  listing the document's version history).
 *   Attachments: this codebase has no per-document attachment concept beyond
 *   the document's asset families (all exported above), so there is no
 *   separate attachments artifact.
 *
 * BINDER EXPORTS AND VERSION BINDING (migration 109)
 *   From a binder, `binderVersions` chooses the files per binder placement:
 *     follow_binding (default)  a BOUND member ships the files as of its bound
 *                               (approved) version — services/documentBinder
 *                               filesAsOfVersion; an unbound member ships the
 *                               latest, exactly as a non-binder export does.
 *     all_major                 the files as of every steady-state version.
 *     all_major_minor           every file version (the "all" behaviour).
 *   Every download rule below still applies to a bound file: an approved
 *   (locked) asset ships watermarked only, expired documents are skipped,
 *   restrict-source applies. A bound version whose files cannot be resolved
 *   (asset deleted, or a legacy asset with no version link) is skipped with
 *   reason bound_version_file_unavailable — never replaced by another file.
 *
 * FILE NAMING
 *   A whitelisted document field (document_number — the default —, title,
 *   brand, country), falling back to the document number when the field is
 *   blank. Characters < > : " / \ | ? * and control characters are stripped
 *   and every in-ZIP path is capped at MAX_PATH_LENGTH characters.
 *
 * FOLDERS
 *   Flat under documents/ by default. When the export originates from a binder
 *   view, the binder's subtree becomes the folder hierarchy (folders named by
 *   binder, nesting preserved) and each document is placed in the folder of
 *   every binder of that subtree it is filed in.
 *
 * LIMITS
 *   MAX_EXPORT_BYTES (5 GB of files) and MAX_EXPORT_ARTIFACTS (50,000 entries)
 *   are checked BEFORE anything is written; an export over either fails with
 *   "Export too large — narrow the selection".
 *
 * STREAMING
 *   The ZIP is written by archiver straight to a temp file on disk, one entry
 *   at a time: each file is streamed from storage (driver.readStream) and the
 *   next is not opened until archiver has consumed the previous one. Nothing —
 *   not the archive, not any single file — is held whole in memory. The runner
 *   then stores the finished file with driver.writeFromFile and the download
 *   route streams it back out.
 *
 * Every rule of the single-document paths still holds: callers pass only ids
 * the requester can read; approved documents ship watermarked files only (or
 * are skipped and listed — never the clean original); expired documents'
 * files are not exported (the file route refuses every download from them);
 * a legal hold does NOT block export (preservation is not secrecy). Every skip
 * is listed, with its reason, in export-summary.csv and in the job note.
 */

import { csvCell } from "../lib/csvSafe.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ZipArchive } from "archiver";
import PdfPrinter from "pdfmake";
import type { TDocumentDefinitions } from "pdfmake/interfaces";
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { extFromName } from "./assetStorage.js";
import { getDriverForAsset } from "./storageConfig.js";
import { getDesignerContext } from "./designer.js";
import { listDocumentAuditTrail, type DocumentAuditEntry } from "./documentAuditTrail.js";
import { getReportFonts } from "./reportBranding.js";
import { filesAsOfVersion } from "./documentBinder.js";

// ---------------------------------------------------------------------------
// Limits (Veeva: 50,000 artifacts, 5 GB)
// ---------------------------------------------------------------------------

export const MAX_EXPORT_BYTES = 5 * 1024 * 1024 * 1024;
export const MAX_EXPORT_ARTIFACTS = 50_000;
export const MAX_PATH_LENGTH = 230;

export class ExportTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportTooLargeError";
  }
}

export type ExportNaming = "document_number" | "title" | "brand" | "country";
export type BinderVersionSelection = "follow_binding" | "all_major" | "all_major_minor";
export const BINDER_VERSION_SELECTIONS: readonly BinderVersionSelection[] = ["follow_binding", "all_major", "all_major_minor"];
export const EXPORT_NAMING_FIELDS: readonly ExportNaming[] = ["document_number", "title", "brand", "country"];

export interface ExportArtifacts {
  viewable: boolean;
  source: boolean;
  metadataCsv: boolean;
  auditCsv: boolean;
  auditPdf: boolean;
  /** One combined audit file (per format) instead of one per document. */
  auditCombined: boolean;
}

export interface DocumentZipOptions {
  /** Legacy switches (the original export dialog): files on/off + which rendition. */
  includeAssets?: boolean;
  includeMetadataCsv?: boolean;
  rendition?: "viewable" | "source";
  /** Explicit artifact selection; overrides the legacy switches when given. */
  artifacts?: Partial<ExportArtifacts>;
  versions?: "latest" | "all";
  naming?: ExportNaming;
  /** Export originated from this binder: its bindings apply (and, by default, its folders). */
  binderId?: number | null;
  /** From a binder: mirror its subtree as folders (default true). */
  mirrorFolders?: boolean;
  /** From a binder: which versions' files to ship (default follow_binding). */
  binderVersions?: BinderVersionSelection;
  /** The user the export is for — required for source files and audit trails. */
  requestedBy?: number;
  /** Where to write the ZIP. Default: a fresh temp directory. */
  outputPath?: string;
  /** Overridable for tests. */
  maxBytes?: number;
  maxArtifacts?: number;
  onProgress?: (processed: number) => void | Promise<void>;
}

export interface ExportSkip {
  document_id: number;
  reason: string;
  artifact?: string;
}

export interface DocumentZipResult {
  /** The finished ZIP on local disk. The caller stores it, then calls cleanup(). */
  zipPath: string;
  size: number;
  fileName: string;
  /** File artifacts (viewable/source files) written. */
  included: number;
  /** Every entry written, including CSVs and audit files. */
  entries: number;
  skipped: ExportSkip[];
  cleanup: () => void;
}

interface DocumentExportRow {
  id: number;
  document_number: string;
  title: string;
  content_type: string;
  current_stage_name: string | null;
  document_state_name: string | null;
  brand_name: string | null;
  molecule_name: string | null;
  therapy_area_name: string | null;
  target_country: string | null;
  division_name: string | null;
  document_type_label: string | null;
  created_by_name: string | null;
  created_at: string;
  approved_at: string | null;
  expires_at: string | null;
  is_disabled: number;
  created_by: number;
  approval_code: string | null;
}

/** Exported for services/scormExport.ts, which reuses `resolveExportFile`. */
export interface AssetPick {
  id: number;
  file_name: string;
  file_path: string;
  mime_type: string;
  storage_provider: string | null;
  is_locked: number;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
}

interface AssetRow extends AssetPick {
  uploaded_by: number | null;
  file_size: number | null;
  asset_version: number;
  version_major: number | null;
  version_minor: number | null;
  root_asset_id: number | null;
}

// Formula-neutralised + RFC 4180 quoted (lib/csvSafe.ts). The audit CSV's
// row_hash column is copied from audit_log as stored — it was computed over the
// original values, never over this cell text — so a neutralised cell (leading
// `'`) must be compared to the hash input without that prefix.
const csvEscape = (value: unknown): string => csvCell(value);

function csv(rows: unknown[][]): string {
  return rows.map((r) => r.map(csvEscape).join(",")).join("\n") + "\n";
}

const CSV_HEADER = [
  "document_id", "document_number", "title", "content_type", "document_type",
  "stage", "state", "brand", "molecule", "therapy_area", "country", "division",
  "created_by", "created_at", "approved_at", "expires_at", "approval_code",
  "is_disabled", "asset_file", "binder_version",
];

/**
 * Pick the one file that leaves the system for this document, using the same
 * rules as the single-asset download route:
 *   locked (approved)          -> the watermarked file; if it is missing the
 *                                 asset is SKIPPED, never silently downgraded
 *                                 to the clean original.
 *   unlocked + converted PDF   -> the converted PDF (Office sources).
 *   otherwise                  -> the stored original.
 *
 * Exported so services/scormExport.ts (Roadmap #80) uses this exact rule rather
 * than a second copy of it. A SCORM package is handed to a training team and
 * onward to a field force, so it is precisely the export that must not become a
 * route to unwatermarked approved bytes — and a duplicated fail-closed rule is
 * one that eventually stops matching.
 */
export function resolveExportFile(
  asset: AssetPick,
): { relPath: string; entryName: string; provider: string | null } | { skip: string } {
  if (asset.is_locked === 1) {
    if (!asset.watermarked_file_path) return { skip: "watermark_pending" };
    const ext = extFromName(asset.watermarked_file_path);
    const base = asset.file_name.replace(/\.[^.]+$/, "");
    return {
      relPath: asset.watermarked_file_path,
      entryName: `${base}.${ext}`,
      provider: asset.storage_provider,
    };
  }
  if (asset.conversion_status === "completed" && asset.converted_pdf_path) {
    const base = asset.file_name.replace(/\.[^.]+$/, "");
    return {
      relPath: asset.converted_pdf_path,
      entryName: `${base}.pdf`,
      provider: asset.storage_provider,
    };
  }
  return { relPath: asset.file_path, entryName: asset.file_name, provider: asset.storage_provider };
}

interface SourceGateContext {
  userId: number;
  restricted: boolean;
  isDesignerOnly: boolean;
}

/**
 * The source (original) file for one asset, or the reason it is withheld —
 * the ?variant=original gates of GET /api/assets/:id/file, in bulk form:
 *
 *   approved (locked)            -> the WATERMARKED file, never the clean
 *                                   original; skipped if the watermark is
 *                                   still pending.
 *   designer-only user           -> only assets they uploaded themselves.
 *   restrict_source_download on  -> the document's creator, the asset's
 *                                   uploader, or a holder of an approved,
 *                                   unexpired download request for this
 *                                   asset (or a legacy document-wide one).
 */
async function resolveSourceExportFile(
  tdb: TenantDb,
  asset: AssetPick & { uploaded_by: number | null },
  doc: { id: number; created_by: number },
  gate: SourceGateContext,
): Promise<{ relPath: string; entryName: string; provider: string | null } | { skip: string }> {
  if (asset.is_locked === 1) return resolveExportFile(asset);
  if (gate.isDesignerOnly && asset.uploaded_by !== gate.userId) return { skip: "designer_source_download_blocked" };
  if (gate.restricted && doc.created_by !== gate.userId && asset.uploaded_by !== gate.userId) {
    const approved = await tdb.get<{ id: number }>(
      `SELECT id FROM download_requests
        WHERE document_id = ? AND requester_id = ? AND status = 'approved'
          AND (asset_id = ? OR asset_id IS NULL)
          AND (expires_at IS NULL OR expires_at::timestamptz > now())`,
      [doc.id, gate.userId, asset.id],
    );
    if (!approved) return { skip: "source_download_approval_required" };
  }
  return { relPath: asset.file_path, entryName: asset.file_name, provider: asset.storage_provider };
}

// ---------------------------------------------------------------------------
// Naming + paths
// ---------------------------------------------------------------------------

/** Remove characters no archive tool or file system accepts in a name. */
export function sanitizeName(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
}

/** Cap an in-ZIP path at MAX_PATH_LENGTH, shortening the file stem first, then folders. */
export function capPath(folder: string, stem: string, suffix: string, max = MAX_PATH_LENGTH): string {
  const join = (f: string, s: string) => (f ? `${f}/${s}${suffix}` : `${s}${suffix}`);
  let f = folder;
  let s = stem;
  if (join(f, s).length <= max) return join(f, s);
  const room = max - (f ? f.length + 1 : 0) - suffix.length;
  if (room >= 8) return join(f, s.slice(0, room).trimEnd());
  // Folders alone are too long: shorten every folder segment evenly.
  const segs = f.split("/");
  const budget = Math.max(8, Math.floor((max - suffix.length - 24) / Math.max(1, segs.length)) - 1);
  f = segs.map((x) => x.slice(0, budget)).join("/");
  s = s.slice(0, Math.max(8, max - f.length - 1 - suffix.length));
  return join(f, s).slice(0, max);
}

function nameBase(doc: DocumentExportRow, naming: ExportNaming): string {
  const raw = naming === "title" ? doc.title
    : naming === "brand" ? (doc.brand_name ?? "")
      : naming === "country" ? (doc.target_country ?? "")
        : doc.document_number;
  const clean = sanitizeName(raw ?? "");
  const fallback = sanitizeName(doc.document_number) || `document-${doc.id}`;
  if (!clean) return fallback;
  // Brand / country are not unique per document: keep the number beside them.
  if (naming === "brand" || naming === "country") return `${clean}_${fallback}`;
  return clean;
}

class UniqueNames {
  private used = new Set<string>();
  claim(folder: string, stem: string, suffix: string): string {
    let candidate = capPath(folder, stem, suffix);
    for (let i = 2; this.used.has(candidate.toLowerCase()); i++) {
      candidate = capPath(folder, `${stem} (${i})`, suffix);
    }
    this.used.add(candidate.toLowerCase());
    return candidate;
  }
}

// ---------------------------------------------------------------------------
// Binder folders
// ---------------------------------------------------------------------------

interface Placement { folder: string; binderId: number; boundVersionId: number | null }

async function binderFolders(
  tdb: TenantDb,
  rootBinderId: number,
  documentIds: number[],
): Promise<Map<number, Placement[]>> {
  const binders = await tdb.all<{ id: number; name: string; parent_binder_id: number | null }>(
    "SELECT id, name, parent_binder_id FROM document_binders",
  );
  const byParent = new Map<number | null, Array<{ id: number; name: string }>>();
  for (const b of binders) {
    const list = byParent.get(b.parent_binder_id) ?? [];
    list.push(b);
    byParent.set(b.parent_binder_id, list);
  }
  const root = binders.find((b) => b.id === rootBinderId);
  const folderOf = new Map<number, string>();
  if (!root) return new Map();
  // Breadth-first from the root, sanitising each binder name as a folder.
  const queue: Array<{ id: number; folder: string; depth: number }> = [
    { id: root.id, folder: sanitizeName(root.name) || `binder-${root.id}`, depth: 0 },
  ];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    folderOf.set(cur.id, cur.folder);
    if (cur.depth > 12) continue; // cycle guard; binder depth is capped at 10
    for (const child of byParent.get(cur.id) ?? []) {
      queue.push({ id: child.id, folder: `${cur.folder}/${sanitizeName(child.name) || `binder-${child.id}`}`, depth: cur.depth + 1 });
    }
  }
  const out = new Map<number, Placement[]>();
  if (documentIds.length === 0) return out;
  const subtree = Array.from(folderOf.keys());
  const rows = await tdb.all<{ binder_id: number; document_id: number; bound_version_id: number | null }>(
    `SELECT binder_id, document_id, bound_version_id FROM document_binder_members
      WHERE binder_id IN (${subtree.map(() => "?").join(",")})
        AND document_id IN (${documentIds.map(() => "?").join(",")})
      ORDER BY binder_id, position, id`,
    [...subtree, ...documentIds],
  );
  for (const r of rows) {
    const list = out.get(Number(r.document_id)) ?? [];
    list.push({
      folder: folderOf.get(Number(r.binder_id))!,
      binderId: Number(r.binder_id),
      boundVersionId: r.bound_version_id === null ? null : Number(r.bound_version_id),
    });
    out.set(Number(r.document_id), list);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Audit trail rendering
// ---------------------------------------------------------------------------

const AUDIT_HEADER = ["document_number", "timestamp", "action", "actor", "actor_type", "target_type", "target_id", "details", "row_hash"];

function auditDetails(e: DocumentAuditEntry): string {
  const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return s; } };
  const after = parse(e.after_json);
  const before = parse(e.before_json);
  const parts: string[] = [];
  if (before != null) parts.push(`before: ${JSON.stringify(before)}`);
  if (after != null) parts.push(`after: ${JSON.stringify(after)}`);
  return parts.join(" | ").slice(0, 4000);
}

function auditRows(docNumber: string, entries: DocumentAuditEntry[]): unknown[][] {
  // Oldest first reads as a history; the Audit tab lists newest first.
  return [...entries].reverse().map((e) => [
    docNumber, e.created_at, e.action, e.actor_name ?? e.actor_id ?? "", e.actor_type ?? "",
    e.target_type ?? "", e.target_id ?? "", auditDetails(e), e.row_hash ?? "",
  ]);
}

function auditPdfStream(title: string, sections: Array<{ docNumber: string; docTitle: string; entries: DocumentAuditEntry[] }>): NodeJS.ReadableStream {
  const printer = new PdfPrinter(getReportFonts());
  const content: unknown[] = [{ text: title, style: "h1" }];
  for (const s of sections) {
    content.push({ text: `${s.docNumber} — ${s.docTitle}`, style: "h2", margin: [0, 12, 0, 4] });
    const body: unknown[][] = [[
      { text: "When (UTC)", style: "th" }, { text: "Action", style: "th" },
      { text: "Actor", style: "th" }, { text: "Details", style: "th" },
    ]];
    for (const e of [...s.entries].reverse()) {
      body.push([
        { text: String(e.created_at ?? ""), style: "td" },
        { text: e.action, style: "td" },
        { text: String(e.actor_name ?? e.actor_id ?? e.actor_type ?? ""), style: "td" },
        { text: auditDetails(e).slice(0, 600), style: "td" },
      ]);
    }
    if (s.entries.length === 0) body.push([{ text: "No audit entries.", colSpan: 4, style: "td" }, {}, {}, {}]);
    content.push({ table: { headerRows: 1, widths: [90, 90, 80, "*"], body }, layout: "lightHorizontalLines" });
  }
  const definition = {
    pageSize: "A4",
    pageOrientation: "landscape",
    defaultStyle: { font: "Inter", fontSize: 7 },
    styles: {
      h1: { fontSize: 13, bold: true },
      h2: { fontSize: 10, bold: true },
      th: { bold: true, fontSize: 7 },
      td: { fontSize: 7 },
    },
    content,
  } as unknown as TDocumentDefinitions;
  const doc = printer.createPdfKitDocument(definition);
  const out = new PassThrough();
  doc.pipe(out);
  doc.end();
  return out;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function resolveArtifacts(o: DocumentZipOptions): ExportArtifacts {
  if (o.artifacts) {
    return {
      viewable: o.artifacts.viewable === true,
      source: o.artifacts.source === true,
      metadataCsv: o.artifacts.metadataCsv === true,
      auditCsv: o.artifacts.auditCsv === true,
      auditPdf: o.artifacts.auditPdf === true,
      auditCombined: o.artifacts.auditCombined === true,
    };
  }
  const files = o.includeAssets !== false;
  return {
    viewable: files && o.rendition !== "source",
    source: files && o.rendition === "source",
    metadataCsv: o.includeMetadataCsv !== false,
    auditCsv: false,
    auditPdf: false,
    auditCombined: false,
  };
}

interface PlannedFile {
  docId: number;
  artifact: "viewable" | "source";
  relPath: string;
  provider: string | null;
  zipPath: string;
  bytes: number;
  versionLabel?: string;
}

/**
 * Build the ZIP. Callers are responsible for having already filtered
 * `documentIds` down to what the requesting user may read — this function is
 * the bundler, not the authoriser.
 */
export async function buildDocumentZip(
  db: Db,
  tenantId: number,
  documentIds: number[],
  options: DocumentZipOptions = {},
): Promise<DocumentZipResult> {
  const tdb = getTenantDb(db, tenantId);
  const art = resolveArtifacts(options);
  const naming: ExportNaming = EXPORT_NAMING_FIELDS.includes(options.naming as ExportNaming)
    ? (options.naming as ExportNaming) : "document_number";
  const allVersions = options.versions === "all"
    || options.binderVersions === "all_major" || options.binderVersions === "all_major_minor";
  const maxBytes = options.maxBytes ?? MAX_EXPORT_BYTES;
  const maxArtifacts = options.maxArtifacts ?? MAX_EXPORT_ARTIFACTS;
  const skipped: ExportSkip[] = [];

  let sourceGate: SourceGateContext | null = null;
  let isExternalDesigner = false;
  if (art.source || art.auditCsv || art.auditPdf) {
    if (!options.requestedBy) throw new Error("source files and audit trails need the requesting user");
    const designer = await getDesignerContext(tdb, options.requestedBy);
    isExternalDesigner = designer.isExternalDesigner;
    if (art.source) {
      const settings = await tdb.get<{ restrict_source_download: number }>(
        "SELECT restrict_source_download FROM tenant_settings", [],
      );
      sourceGate = {
        userId: options.requestedBy,
        // Default to restricted when no settings row exists, as the file route does.
        restricted: !settings || settings.restrict_source_download !== 0,
        isDesignerOnly: designer.isDesignerOnly,
      };
    }
  }

  const placements = options.binderId ? await binderFolders(tdb, options.binderId, documentIds) : null;
  const mirror = placements !== null && options.mirrorFolders !== false;
  // From a binder the binding rule applies. Callers that predate binding and
  // ask for versions "all" get every file version, as before.
  const binderVersions: BinderVersionSelection | null = placements
    ? (BINDER_VERSION_SELECTIONS.includes(options.binderVersions as BinderVersionSelection)
      ? options.binderVersions as BinderVersionSelection
      : options.versions === "all" ? "all_major_minor" : "follow_binding")
    : null;
  const rootFolder = mirror ? "" : "documents";
  const versionLabelOf = new Map<number, string>();
  const labelFor = async (versionId: number): Promise<string> => {
    if (!versionLabelOf.has(versionId)) {
      const v = await tdb.get<{ major_version: number | null; minor_version: number | null }>(
        "SELECT major_version, minor_version FROM document_versions WHERE id = ?", [versionId],
      );
      versionLabelOf.set(versionId, `${v?.major_version ?? 0}.${v?.minor_version ?? 0}`);
    }
    return versionLabelOf.get(versionId)!;
  };
  const names = new UniqueNames();

  // ---- Phase 1: plan every entry and check the limits BEFORE writing ------
  const docs = new Map<number, DocumentExportRow>();
  const planned: PlannedFile[] = [];
  const summary: unknown[][] = [["document_id", "document_number", "artifact", "path_in_zip", "status", "reason", "version"]];
  const metadata: unknown[][] = [CSV_HEADER];
  const versionRows: unknown[][] = [["document_id", "document_number", "version", "status", "change_reason", "created_at"]];
  const primaryEntry = new Map<number, string>();

  for (const documentId of documentIds) {
    const doc = await tdb.get<DocumentExportRow>(
      `SELECT d.id, d.document_number, d.title, d.content_type, d.target_country,
              d.created_at, d.approved_at, d.expires_at, d.is_disabled, d.created_by,
              st.name AS current_stage_name,
              ds.name AS document_state_name,
              b.name AS brand_name, mo.inn_name AS molecule_name, ta.name AS therapy_area_name,
              dv.name AS division_name, ct.type_label AS document_type_label,
              cu.name AS created_by_name,
              (SELECT ac.code FROM approval_codes ac
                WHERE ac.document_id = d.id AND ac.status = 'active'
                ORDER BY ac.issued_at DESC, ac.id DESC LIMIT 1) AS approval_code
         FROM documents d
         LEFT JOIN stages st ON st.id = d.current_stage_id
         LEFT JOIN document_states ds ON ds.id = st.document_state_id
         LEFT JOIN brands b ON b.id = d.brand_id
         LEFT JOIN molecules mo ON mo.id = d.molecule_id
         LEFT JOIN therapy_areas ta ON ta.id = d.therapy_area_id
         LEFT JOIN divisions dv ON dv.id = d.division_id
         LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
         LEFT JOIN users cu ON cu.id = d.created_by
        WHERE d.id = ?`,
      [documentId],
    );
    if (!doc) {
      skipped.push({ document_id: documentId, reason: "not_found" });
      summary.push([documentId, "", "document", "", "skipped", "not_found", ""]);
      continue;
    }
    docs.set(documentId, doc);
    const base = nameBase(doc, naming);
    // Where this document lands and which binding each landing carries. A
    // document filed in two sections with different bindings is exported once
    // per placement when folders are mirrored, and once per DISTINCT binding
    // when they are not.
    let docPlacements: Placement[] = placements
      ? (placements.get(documentId) ?? [{ folder: "_not in this binder", binderId: 0, boundVersionId: null }])
      : [{ folder: rootFolder, binderId: 0, boundVersionId: null }];
    if (placements && !mirror) {
      const seen = new Set<string>();
      docPlacements = docPlacements
        .map((p) => ({ ...p, folder: rootFolder }))
        .filter((p) => { const k = String(p.boundVersionId); if (seen.has(k)) return false; seen.add(k); return true; });
    }
    const docFolders = docPlacements.map((p) => p.folder);
    const bindingLabels: string[] = [];

    if (art.viewable || art.source) {
      // The file route refuses EVERY download from an expired document; an
      // export is a download, so it does the same (metadata still listed).
      const expired = doc.expires_at != null && new Date(doc.expires_at).getTime() < Date.now();
      if (expired) {
        skipped.push({ document_id: documentId, reason: "document_expired" });
        summary.push([documentId, doc.document_number, "files", "", "skipped", "document_expired", ""]);
      } else {
        const loadAssets = async (all: boolean) => tdb.all<AssetRow>(
          `SELECT a.id, a.file_name, a.file_path, a.mime_type, a.storage_provider, a.uploaded_by,
                  a.is_locked, a.watermarked_file_path, a.converted_pdf_path, a.conversion_status,
                  a.file_size, a.asset_version, a.version_major, a.version_minor, a.root_asset_id
             FROM assets a
            WHERE a.document_id = ?
              ${all ? "" : `AND a.asset_version = (
                SELECT MAX(v.asset_version) FROM assets v
                 WHERE COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))`}
            ORDER BY a.id DESC`,
          [documentId],
        );
        // One "file set" per distinct selection: which asset rows, the name
        // suffix that says which version they are, the folders they go to.
        interface FileSet { assets: AssetRow[]; suffix: (a: AssetRow) => string; folders: string[]; label: string; bound: boolean }
        const fileSets: FileSet[] = [];
        const everyVersion = (a: AssetRow) => `_v${a.version_major ?? 0}.${a.version_minor ?? a.asset_version}`;
        if (binderVersions === "all_major_minor" || (!binderVersions && allVersions)) {
          fileSets.push({ assets: await loadAssets(true), suffix: everyVersion, folders: docFolders, label: "all versions", bound: false });
        } else if (binderVersions === "all_major") {
          const majors = await tdb.all<{ id: number; major_version: number | null; minor_version: number | null }>(
            `SELECT id, major_version, minor_version FROM document_versions
              WHERE document_id = ? AND version_status = 'steady_state' ORDER BY version_number ASC`,
            [documentId],
          );
          const seenAsset = new Set<number>();
          for (const v of majors) {
            const label = `${v.major_version ?? 0}.${v.minor_version ?? 0}`;
            const rows = (await filesAsOfVersion(tdb, documentId, Number(v.id))).filter((a) => !seenAsset.has(a.id));
            for (const a of rows) seenAsset.add(a.id);
            if (rows.length > 0) fileSets.push({ assets: rows as AssetRow[], suffix: () => `_v${label}`, folders: docFolders, label, bound: false });
          }
          if (majors.length === 0) {
            skipped.push({ document_id: documentId, reason: "no_steady_state_version" });
            summary.push([documentId, doc.document_number, "files", "", "skipped", "no_steady_state_version", ""]);
          }
        } else if (binderVersions === "follow_binding") {
          // Group placements by binding so one resolution serves every folder.
          const byBinding = new Map<string, Placement[]>();
          for (const p of docPlacements) {
            const k = String(p.boundVersionId);
            byBinding.set(k, [...(byBinding.get(k) ?? []), p]);
          }
          for (const [, group] of byBinding) {
            const bound = group[0]!.boundVersionId;
            const folders = group.map((g) => g.folder);
            if (bound === null) {
              fileSets.push({ assets: (await loadAssets(false)).slice(0, 1), suffix: () => "", folders, label: "latest", bound: false });
              continue;
            }
            const label = await labelFor(bound);
            const rows = await filesAsOfVersion(tdb, documentId, bound);
            if (rows.length === 0) {
              skipped.push({ document_id: documentId, reason: "bound_version_file_unavailable" });
              summary.push([documentId, doc.document_number, "files", "", "skipped", "bound_version_file_unavailable", `${label} (bound)`]);
              bindingLabels.push(`${label} (bound)`);
              continue;
            }
            fileSets.push({ assets: (rows as AssetRow[]).slice(0, 1), suffix: () => `_v${label}`, folders, label: `${label} (bound)`, bound: true });
          }
        } else {
          // "Latest" keeps the historic behaviour: the most recently added
          // family's newest version, one file per document.
          fileSets.push({ assets: (await loadAssets(false)).slice(0, 1), suffix: () => "", folders: docFolders, label: "latest", bound: false });
        }
        for (const fs of fileSets) if (!bindingLabels.includes(fs.label)) bindingLabels.push(fs.label);
        if (fileSets.every((f) => f.assets.length === 0) && !skipped.some((x) => x.document_id === documentId)) {
          skipped.push({ document_id: documentId, reason: "no_asset" });
          summary.push([documentId, doc.document_number, "files", "", "skipped", "no_asset", ""]);
        }
        const kinds: Array<"viewable" | "source"> = [
          ...(art.viewable ? ["viewable" as const] : []),
          ...(art.source ? ["source" as const] : []),
        ];
        for (const set of fileSets) {
          for (const asset of set.assets) {
            for (const kind of kinds) {
              const pick = kind === "source" && sourceGate
                ? await resolveSourceExportFile(tdb, asset, doc, sourceGate)
                : resolveExportFile(asset);
              if ("skip" in pick) {
                skipped.push({ document_id: documentId, reason: pick.skip, ...(art.viewable && art.source ? { artifact: kind } : {}) });
                summary.push([documentId, doc.document_number, kind, "", "skipped", pick.skip, set.label]);
                continue;
              }
              const ext = extFromName(pick.entryName) || extFromName(pick.relPath);
              const version = set.suffix(asset);
              const kindSuffix = art.viewable && art.source ? (kind === "source" ? "_source" : "_viewable") : "";
              for (const folder of set.folders) {
                const zipPath = names.claim(folder, base, `${version}${kindSuffix}${ext ? `.${ext}` : ""}`);
                planned.push({
                  docId: documentId, artifact: kind, relPath: pick.relPath, provider: pick.provider, zipPath,
                  bytes: Number(asset.file_size ?? 0), versionLabel: set.label,
                });
                if (!primaryEntry.has(documentId)) primaryEntry.set(documentId, zipPath);
              }
            }
          }
        }
      }
    }

    if (allVersions) {
      const versions = await tdb.all<{ major_version: number; minor_version: number; version_status: string; change_reason: string | null; created_at: string }>(
        `SELECT major_version, minor_version, version_status, change_reason, created_at
           FROM document_versions WHERE document_id = ? ORDER BY version_number ASC`,
        [documentId],
      );
      for (const v of versions) {
        versionRows.push([doc.id, doc.document_number, `${v.major_version}.${v.minor_version}`, v.version_status, v.change_reason ?? "", v.created_at]);
      }
    }

    metadata.push([
      String(doc.id), doc.document_number, doc.title, doc.content_type,
      doc.document_type_label ?? "", doc.current_stage_name ?? "", doc.document_state_name ?? "",
      doc.brand_name ?? "", doc.molecule_name ?? "", doc.therapy_area_name ?? "",
      doc.target_country ?? "", doc.division_name ?? "", doc.created_by_name ?? "",
      doc.created_at, doc.approved_at ?? "", doc.expires_at ?? "", doc.approval_code ?? "",
      doc.is_disabled === 1 ? "yes" : "no", primaryEntry.get(documentId) ?? "",
      bindingLabels.join("; "),
    ]);
  }

  const auditWanted = (art.auditCsv || art.auditPdf) && !isExternalDesigner;
  if ((art.auditCsv || art.auditPdf) && isExternalDesigner) {
    // The Audit tab is hidden from External Designers; so is the export of it.
    for (const id of docs.keys()) skipped.push({ document_id: id, reason: "audit_not_available", artifact: "audit" });
  }
  const perDocAudit = (art.auditCsv ? 1 : 0) + (art.auditPdf ? 1 : 0);
  const auditEntryCount = auditWanted ? (art.auditCombined ? perDocAudit : docs.size * perDocAudit) : 0;
  const totalEntries = planned.length + auditEntryCount + (art.metadataCsv ? 1 : 0) + (allVersions ? 1 : 0) + 1;
  const totalBytes = planned.reduce((sum, p) => sum + p.bytes, 0);
  const gb = (n: number) => (n / (1024 * 1024 * 1024)).toFixed(2);
  if (totalBytes > maxBytes) {
    throw new ExportTooLargeError(
      `Export too large — narrow the selection: the files add up to ${gb(totalBytes)} GB and the limit is ${gb(maxBytes)} GB.`,
    );
  }
  if (totalEntries > maxArtifacts) {
    throw new ExportTooLargeError(
      `Export too large — narrow the selection: ${totalEntries} files would be exported and the limit is ${maxArtifacts}.`,
    );
  }

  // ---- Phase 2: stream every entry into a ZIP on disk ------------------
  const tmpDir = options.outputPath ? null : fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-doc-zip-"));
  const zipPath = options.outputPath ?? path.join(tmpDir!, "export.zip");
  const cleanup = () => {
    try {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      else fs.rmSync(zipPath, { force: true });
    } catch { /* best effort */ }
  };
  const output = fs.createWriteStream(zipPath);
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const finished = new Promise<void>((resolve, reject) => {
    output.on("close", () => resolve());
    output.on("error", reject);
    archive.on("error", reject);
  });
  // `finished` can reject before anything awaits it; without this no-op handler
  // that is an unhandled rejection, which terminates the process on modern
  // Node. The real error still reaches the caller through the awaits below.
  finished.catch(() => undefined);
  archive.pipe(output);

  /** Append one entry and wait until archiver has consumed it. */
  const appendAndWait = (source: NodeJS.ReadableStream | string | Buffer, name: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const onEntry = (entry: { name: string }) => {
        if (entry.name !== name) return;
        archive.off("entry", onEntry);
        archive.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => { archive.off("entry", onEntry); reject(err); };
      archive.on("entry", onEntry);
      archive.once("error", onError);
      archive.append(source as never, { name });
    });

  let included = 0;
  let entries = 0;
  let processed = 0;
  try {
    const plannedByDoc = new Map<number, PlannedFile[]>();
    for (const p of planned) {
      const list = plannedByDoc.get(p.docId) ?? [];
      list.push(p);
      plannedByDoc.set(p.docId, list);
    }
    const combinedAudit: Array<{ docNumber: string; docTitle: string; entries: DocumentAuditEntry[] }> = [];
    const combinedAuditRows: unknown[][] = [AUDIT_HEADER];

    for (const documentId of documentIds) {
      processed += 1;
      const doc = docs.get(documentId);
      for (const p of plannedByDoc.get(documentId) ?? []) {
        let source: NodeJS.ReadableStream | Buffer;
        try {
          const driver = await getDriverForAsset(tenantId, tdb, p.provider);
          source = driver.readStream ? await driver.readStream(p.relPath) : await driver.read(p.relPath);
        } catch (err) {
          logger.info({ documentId, err: (err as Error).message }, "document export: file unreadable — skipped");
          skipped.push({ document_id: documentId, reason: "file_missing", ...(p.artifact === "source" && art.viewable ? { artifact: p.artifact } : {}) });
          summary.push([documentId, doc?.document_number ?? "", p.artifact, "", "skipped", "file_missing", p.versionLabel ?? ""]);
          continue;
        }
        await appendAndWait(source, p.zipPath);
        included += 1;
        entries += 1;
        summary.push([documentId, doc?.document_number ?? "", p.artifact, p.zipPath, "included", "", p.versionLabel ?? ""]);
      }
      if (doc && auditWanted) {
        const trail = await listDocumentAuditTrail(tdb, tenantId, documentId);
        const base = nameBase(doc, naming);
        if (art.auditCombined) {
          combinedAuditRows.push(...auditRows(doc.document_number, trail));
          combinedAudit.push({ docNumber: doc.document_number, docTitle: doc.title, entries: trail });
        } else {
          if (art.auditCsv) {
            const name = names.claim("audit-trail", base, "_audit.csv");
            await appendAndWait(csv([AUDIT_HEADER, ...auditRows(doc.document_number, trail)]), name);
            entries += 1;
            summary.push([documentId, doc.document_number, "audit_csv", name, "included", "", ""]);
          }
          if (art.auditPdf) {
            const name = names.claim("audit-trail", base, "_audit.pdf");
            await appendAndWait(auditPdfStream(`Audit trail — ${doc.document_number}`, [{ docNumber: doc.document_number, docTitle: doc.title, entries: trail }]), name);
            entries += 1;
            summary.push([documentId, doc.document_number, "audit_pdf", name, "included", "", ""]);
          }
        }
      }
      await options.onProgress?.(processed);
    }

    if (auditWanted && art.auditCombined) {
      if (art.auditCsv) { await appendAndWait(csv(combinedAuditRows), "audit-trail.csv"); entries += 1; }
      if (art.auditPdf) { await appendAndWait(auditPdfStream("Audit trail", combinedAudit), "audit-trail.pdf"); entries += 1; }
    }
    if (art.metadataCsv) { await appendAndWait(csv(metadata), "metadata.csv"); entries += 1; }
    if (allVersions) { await appendAndWait(csv(versionRows), "versions.csv"); entries += 1; }
    // Always shipped: what is in the archive and what was left out, and why.
    await appendAndWait(csv(summary), "export-summary.csv");
    entries += 1;

    await archive.finalize();
    await finished;
    const size = fs.statSync(zipPath).size;
    return {
      zipPath,
      size,
      fileName: `documents-export-${new Date().toISOString().slice(0, 10)}.zip`,
      included,
      entries,
      skipped,
      cleanup,
    };
  } catch (err) {
    archive.destroy();
    output.destroy();
    cleanup();
    throw err;
  }
}
