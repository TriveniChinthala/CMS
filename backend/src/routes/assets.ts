import { csvCell } from "../lib/csvSafe.js";
import { Router, type IRouter, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { db as rawDb, withTransaction } from "../db/pg/index.js";
import {
  uploadToTempWithTenantLimit as uploadWithTenantLimit,
  detectFileExt,
  writeUploadedFile,
  analysisBytes,
  fingerprintUploadedFile,
  type UploadedFile,
} from "../services/uploadedFile.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit, type AuditEntry } from "../services/audit.js";
import { logActivity } from "../services/analytics/activity-logger.js";
import { requireUser } from "../middleware/auth.js";
import {
  canRead,
  canEdit,
  canTransition,
  canAnnotateDocument,
  getUserRoleIds,
  isDocumentLocked,
  bumpDocumentVersionForAsset,
  type DocumentRow,
  type StageRow,
} from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import {
  addDocumentToBinder, ancestorChain, assertBinderUnlocked, assertBinderVisible,
  auditBinderMembership, BinderValidationError, getBinder, resolveBinderAccess,
} from "../services/documentBinder.js";
import { notifyBinderMembershipChange } from "../services/binderNotifications.js";
import {
  UPLOADS_ROOT,
  ALLOWED_EXTENSIONS,
  EXTENSION_TO_MIME,
  DEFAULT_MAX_UPLOAD_MB,
  relativeAssetPath,
  extFromName,
  isExtensionAllowed,
  readAssetFile,
  tierForExt,
  expectedDetectedExts,
} from "../services/assetStorage.js";
import { triggerOfficeConversion } from "../services/conversionRunner.js";
import {
  getStorageDriver,
  getDriverForAsset,
} from "../services/storageConfig.js";
import { recordUploadForScan, malwareBlock } from "../services/malwareScan.js";
import { findFilenameClashes, MAX_FILENAME_CHECK } from "../services/filenameClash.js";
import { getDesignerContext, externalDesignerCanAccess } from "../services/designer.js";
import { propagateSourceDocumentUpdate } from "../services/translations.js";
import {
  checkForDuplicates,
  insertFingerprint,
  type Fingerprint,
  type DuplicateMatch,
} from "../services/duplicate-detector.js";
import { runInlineAssetAnalysis } from "../services/dam/pipeline.js";
import {
  runBackgroundAssetProcessing,
  triggerRenditionRegeneration,
} from "../services/dam/processing.js";
import type { SimilarityWarning } from "../services/dam/similarity-engine.js";
import { isUnderLegalHold, activeHoldForItem, legalHoldMessage } from "../services/dam/legal-hold.js";

const router: IRouter = Router();
router.use(requireUser);

/**
 * Legal-hold write gate for asset routes (mirrors the one in routes/documents.ts).
 * Returns true when it has already answered 423.
 */
async function blockedByLegalHold(req: Request, res: Response, documentId: number): Promise<boolean> {
  const block = await legalHoldBlock(req.tenantId!, documentId);
  if (!block) return false;
  res.status(block.status).json(block.body);
  return true;
}

/** A refusal as the HTTP route answers it: status + JSON body. */
export interface AttachBlock {
  status: number;
  body: { error: string; message?: string; [key: string]: unknown };
}

async function legalHoldBlock(tenantId: number, documentId: number): Promise<AttachBlock | null> {
  if (!(await isUnderLegalHold(rawDb, tenantId, "document", documentId))) return null;
  const hold = await activeHoldForItem(rawDb, tenantId, "document", documentId);
  const name = hold?.name ?? "(unknown)";
  const reason = hold?.reason ?? "(not recorded)";
  return {
    status: 423,
    body: {
      error: "legal_hold",
      message: legalHoldMessage({ name, reason }),
      hold: { id: hold?.id ?? null, name, reason, placed_at: hold?.placed_at ?? null },
    },
  };
}

/**
 * Who is acting, for audit purposes. An HTTP handler derives it from the
 * request (actorFromRequest); a background job (the async bulk upload) records
 * it when the request is accepted and replays it, so the audit rows it writes
 * after the request has ended still carry the originating user, IP and agent.
 */
export interface AssetActor {
  tenantId: number;
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

function actorFromRequest(req: Request): AssetActor {
  return {
    tenantId: req.tenantId!,
    userId: req.session.userId!,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

function auditAsActor(
  actor: AssetActor,
  doc: Pick<DocumentRow, "id" | "document_number" | "title">,
  action: string,
  extra: Partial<AuditEntry> = {},
): void {
  void writeAudit(rawDb, {
    ...extra,
    actorId: actor.userId,
    actorType: "user",
    action,
    tenantId: actor.tenantId,
    module: extra.module ?? "documents",
    entityType: extra.entityType ?? "document",
    entityId: extra.entityId ?? String(doc.id),
    entityLabel: extra.entityLabel ?? `${doc.document_number} — ${doc.title}`,
    targetType: extra.targetType ?? "document",
    targetId: extra.targetId ?? doc.id,
    source: extra.source ?? "ui",
    ipAddress: extra.ipAddress ?? actor.ipAddress ?? null,
    userAgent: extra.userAgent ?? actor.userAgent ?? null,
  }).catch(() => undefined);
}

function auditOnDocument(
  req: Request,
  doc: Pick<DocumentRow, "id" | "document_number" | "title">,
  action: string,
  extra: Partial<AuditEntry> = {},
): void {
  auditAsActor(actorFromRequest(req), doc, action, extra);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface AssetRow {
  id: number;
  tenant_id: number;
  /** NULL for a standalone DAM library asset (migration 044). */
  document_id: number | null;
  document_version_id: number | null;
  file_name: string;
  mime_type: string;
  file_path: string;
  file_size: number;
  asset_version: number;
  // Regulated major.minor display version -- see services/document.ts
  // versionLabel and services/assetWatermarkRunner.ts for the promotion rule.
  version_major: number;
  version_minor: number;
  is_locked: number;
  watermarked_file_path: string | null;
  watermark_error: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  conversion_error: string | null;
  uploaded_by: number | null;
  storage_provider: string;
  /** CMS-250 — see services/malwareScan.ts. */
  scan_status: string;
  uploaded_at: string;
  created_at: string;
  root_asset_id: number | null;
  /** Soft delete (DAM library assets). */
  deleted_at: string | null;
}

interface AnnotationRow {
  id: number;
  tenant_id: number;
  asset_id: number;
  page: number;
  x: number;
  y: number;
  comment: string;
  status: "open" | "resolved" | "wont_fix";
  author_id: number;
  resolved_by_id: number | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  timestamp_seconds: number | null;
  time_range_end_seconds: number | null;
  resolved_in_version: number | null;
  annotation_type: string;
  geometry_json: string | null;
  color: string | null;
}

// Prompt 2 — multi-type annotations (+ sticky notes: point + color, like comments).
// CMS-176: line/anchor/permalink/document_link added — reuse the existing
// point/rect geometry conventions rather than a new table (see backend/src
// annotations design notes).
export const ANNOTATION_TYPES = [
  "comment", "sticky", "highlight", "underline", "strikethrough", "drawing", "stamp",
  "line", "anchor", "permalink", "document_link",
] as const;
export type AnnotationType = (typeof ANNOTATION_TYPES)[number];
const RECT_TYPES: ReadonlySet<string> = new Set(["highlight", "underline", "strikethrough"]);
// Point types place directly via the row's own x/y columns, like comment/sticky.
const POINT_TYPES: ReadonlySet<string> = new Set(["comment", "sticky", "anchor", "permalink"]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_DRAW_POINTS = 2000;

function isUnit(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
}

// Validates the geometry payload for a given annotation type and returns the
// canonical JSON string to store plus the representative anchor point (kept in
// the legacy x/y columns so their 0..1 CHECKs remain meaningful). Returns an
// error string on invalid input.
export function validateGeometry(
  type: AnnotationType,
  geometry: unknown,
): { json: string | null; anchor: { x: number; y: number } | null } | { error: string } {
  if (POINT_TYPES.has(type)) {
    return { json: null, anchor: null }; // point annotations use x/y directly, no geometry
  }
  if (type === "document_link") {
    if (geometry === undefined || geometry === null || typeof geometry !== "object") {
      return { error: "geometry_json is required for this annotation type" };
    }
    const targetId = (geometry as Record<string, unknown>).target_document_id;
    if (!Number.isInteger(targetId) || (targetId as number) <= 0) {
      return { error: "geometry target_document_id must be a positive integer" };
    }
    // Placement point comes from the row's own x/y columns, like stamp.
    return { json: JSON.stringify({ target_document_id: targetId }), anchor: null };
  }
  if (geometry === undefined || geometry === null || typeof geometry !== "object") {
    return { error: "geometry_json is required for this annotation type" };
  }
  const g = geometry as Record<string, unknown>;
  if (type === "line") {
    const { x1, y1, x2, y2 } = g;
    if (!isUnit(x1) || !isUnit(y1) || !isUnit(x2) || !isUnit(y2)) {
      return { error: "geometry x1/y1/x2/y2 must be 0..1" };
    }
    return { json: JSON.stringify({ x1, y1, x2, y2 }), anchor: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 } };
  }
  if (RECT_TYPES.has(type)) {
    const { x, y, w, h } = g;
    if (!isUnit(x) || !isUnit(y)) return { error: "geometry x/y must be 0..1" };
    if (typeof w !== "number" || typeof h !== "number" || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return { error: "geometry w/h must be > 0" };
    }
    if (x + w > 1.0001 || y + h > 1.0001) return { error: "geometry rectangle must stay within the page" };
    return { json: JSON.stringify({ x, y, w, h }), anchor: { x, y } };
  }
  if (type === "drawing") {
    const pts = g.points;
    if (!Array.isArray(pts) || pts.length < 2) return { error: "drawing needs at least 2 points" };
    if (pts.length > MAX_DRAW_POINTS) return { error: `drawing is limited to ${MAX_DRAW_POINTS} points` };
    const clean: { x: number; y: number }[] = [];
    for (const p of pts) {
      const px = (p as Record<string, unknown>)?.x;
      const py = (p as Record<string, unknown>)?.y;
      if (!isUnit(px) || !isUnit(py)) return { error: "drawing points must be 0..1" };
      clean.push({ x: px, y: py });
    }
    return { json: JSON.stringify({ points: clean }), anchor: { x: clean[0].x, y: clean[0].y } };
  }
  // stamp — label + placement point (placement stored in x/y columns).
  const label = typeof g.label === "string" ? g.label.trim() : "";
  if (!label) return { error: "stamp label is required" };
  if (label.length > 50) return { error: "stamp label must be <= 50 chars" };
  return { json: JSON.stringify({ label }), anchor: null };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
/** Exported for routes/canva.ts, which addresses documents by the same
 *  `/documents/:id/...` param and must answer 400/404 identically. */
export async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  return doc;
}

async function loadAssetOrFail(req: Request, res: Response): Promise<AssetRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const a = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [id]);
  if (!a) { res.status(404).json({ error: "not_found" }); return null; }
  return a;
}

async function loadAnnotationOrFail(req: Request, res: Response): Promise<AnnotationRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const a = await req.tenantDb!.get<AnnotationRow>("SELECT * FROM annotations WHERE id = ?", [id]);
  if (!a) { res.status(404).json({ error: "not_found" }); return null; }
  return a;
}

async function canAnnotate(req: Request, doc: DocumentRow, userId: number): Promise<boolean> {
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  return canAnnotateDocument(req.tenantDb!, doc, userId, effectiveRoleIds);
}

async function canDeleteAsset(req: Request, doc: DocumentRow, asset: AssetRow, userId: number): Promise<boolean> {
  if (asset.uploaded_by === userId) return true;
  const tdb = req.tenantDb!;
  const userRoleIds = await getUserRoleIds(tdb, userId);
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  const transitions = await tdb.all<{ id: number; required_role_id: number | null }>(
    "SELECT id, required_role_id FROM transitions WHERE from_stage_id = ?",
    [stage.id],
  );
  for (const t of transitions) {
    if (await canTransition({
      tdb, userRoleIds, fromStage: stage, transition: { required_role_id: t.required_role_id },
    })) {
      return true;
    }
  }
  return false;
}

async function canWrite(req: Request, doc: DocumentRow, userId: number): Promise<boolean> {
  return canWriteDocument(req.tenantDb!, doc, userId);
}

async function canWriteDocument(tdb: TenantDb, doc: DocumentRow, userId: number): Promise<boolean> {
  // Step 18c — document-level content lock wins over creator/role grants.
  // Without this, the creator-bypass below + canEdit's "can do any outbound
  // transition" semantic combined to permit asset uploads on approved docs
  // (Final Approval's "Reject" send-back is unrestricted, so canEdit=true
  // for everyone there).
  if (await isDocumentLocked(tdb, doc)) return false;
  if (doc.created_by === userId) return true;
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  const userRoleIds = await getUserRoleIds(tdb, userId);
  return canEdit(tdb, userRoleIds, stage);
}

// ---------------------------------------------------------------------------
// Step 29 — duplicate detection helpers.
//
// Detection is ADVISORY: it must never fail an upload. Both the candidate
// fingerprinting/scan and the post-save fingerprint persistence are wrapped so
// any error (undecodable image, sharp failure, DB hiccup) is logged and the
// upload proceeds with zero warnings rather than a 500.
// ---------------------------------------------------------------------------

/** The slice of an attach context the best-effort helpers below need. */
type HelperCtx = Pick<AttachContext, "tenantId" | "tdb" | "log">;

function helperCtx(req: Request): HelperCtx {
  return { tenantId: req.tenantId!, tdb: req.tenantDb!, log: req.log };
}

/** Predicate that gates each duplicate match by the caller's read access to its
 *  document (tenant scoping alone isn't enough — brand DAC restricts further). */
function makeCanReadDocument(
  tdb: TenantDb,
  userRoleIds: number[],
  userId: number,
): (documentId: number) => Promise<boolean> {
  return async (documentId: number): Promise<boolean> => {
    const d = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
    if (!d) return false;
    return canRead(tdb, userRoleIds, d, userId);
  };
}

/** Best-effort fingerprint + duplicate scan. Never throws. */
async function safeDetectDuplicates(
  ctx: HelperCtx,
  file: AttachableFile,
  mime: string,
  userRoleIds: number[],
  userId: number,
  excludeAssetIds: number[],
): Promise<{ fingerprint: Fingerprint | null; warnings: DuplicateMatch[] }> {
  try {
    const fingerprint = await fingerprintUploadedFile(file, mime);
    const canReadDocument = makeCanReadDocument(ctx.tdb, userRoleIds, userId);
    const dup = await checkForDuplicates(
      ctx.tdb, fingerprint, file.originalname, excludeAssetIds, canReadDocument,
    );
    return { fingerprint, warnings: dup.matches };
  } catch (err) {
    ctx.log.warn(
      { err: (err as Error).message },
      "duplicate detection failed; proceeding without warnings",
    );
    return { fingerprint: null, warnings: [] };
  }
}

/** Best-effort fingerprint persistence for a freshly-saved asset. Never throws.
 *  Runs OUTSIDE the asset transaction so a fingerprint failure can't roll back
 *  (or otherwise affect) the committed upload. A missing row self-heals on the
 *  next boot-time backfill. */
async function safeInsertFingerprint(
  ctx: HelperCtx,
  assetId: number,
  fingerprint: Fingerprint | null,
  fileName: string,
  fileSize: number,
  mime: string,
): Promise<void> {
  if (!fingerprint) return;
  try {
    await insertFingerprint(ctx.tdb, assetId, fingerprint, fileName, fileSize, mime);
  } catch (err) {
    ctx.log.warn(
      { assetId, err: (err as Error).message },
      "fingerprint insert failed; upload kept",
    );
  }
}

/**
 * DAM: metadata + perceptual hash + dominant colours. Best-effort — a DAM
 * failure must never affect an already-committed upload.
 */
async function safeRunDamPipeline(
  ctx: HelperCtx,
  assetId: number,
  file: AttachableFile,
  mime: string,
  isNewVersion = false,
): Promise<SimilarityWarning[]> {
  let warnings: SimilarityWarning[] = [];
  try {
    warnings = await runInlineAssetAnalysis({
      db: rawDb,
      tenantId: ctx.tenantId,
      assetId,
      buffer: await analysisBytes(file),
      absPath: file.path,
      fileName: file.originalname,
      mimeType: mime,
    });
  } catch (err) {
    ctx.log.warn({ assetId, err: (err as Error).message }, "dam: inline analysis failed");
  }
  // Renditions run async — the upload response never waits on Sharp/ffmpeg.
  if (isNewVersion) triggerRenditionRegeneration(ctx.tenantId, assetId);
  else runBackgroundAssetProcessing(ctx.tenantId, assetId);
  return warnings;
}

// ---------------------------------------------------------------------------
// Asset creation core — shared by the single-file HTTP upload below and by the
// ZIP+CSV bulk-upload path (services/documentBulkUpload.ts).
//
// Everything from "is this document allowed to take another asset" through
// "the asset.upload audit row is written" lives in attachAssetToDocument, so
// there is exactly ONE implementation of the extension allowlist, the
// magic-byte sniff, the one-asset-per-document limit, duplicate fingerprinting,
// the storage-driver resolution + INSERT + root_asset_id fixup, the byte write
// and its compensating delete, the DAM pipeline and the audit entry. A bulk
// endpoint carrying a second, drifting copy of that sequence would be a
// compliance regression in a regulated system, not a convenience.
//
// The DOCUMENT-LEVEL AUTHORISATION gates (canRead, legal hold, document lock,
// canWrite) deliberately stay OUT of this function and remain the caller's
// job: the single-file route answers them with HTTP codes against a document
// the user asked for by id, while the bulk path runs the single-document
// POST /api/documents create-route's own gate ladder against a document it
// just created for this user. Both callers must gate; neither may skip.
//
// Failures are raised as AssetAttachError carrying the exact {status, body}
// the single-file route returned before this refactor, so handleUpload's
// observable behaviour is unchanged.
// ---------------------------------------------------------------------------

/** An upload on disk (HTTP) or bytes in memory (a ZIP entry) — see services/uploadedFile.ts. */
export type AttachableFile = UploadedFile;

export class AssetAttachError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: Record<string, unknown>,
  ) {
    super(typeof body.error === "string" ? body.error : "asset_attach_failed");
    this.name = "AssetAttachError";
  }
}

export interface AttachAssetResult {
  asset: AssetRow;
  duplicateWarnings: DuplicateMatch[];
  similarityWarnings: SimilarityWarning[];
  binderFilingError?: string;
}

/**
 * Everything the attach core needs to know about who is attaching and where,
 * passed explicitly rather than read off an Express request: the async bulk
 * upload (services/documentBulkUpload.ts, run by the bulk-job runner) calls
 * this after its originating request has ended. HTTP handlers build one with
 * attachContextFromRequest, so their behaviour is unchanged.
 */
export interface AttachContext extends AssetActor {
  tdb: TenantDb;
  /** The role ids the duplicate scan's read-access filter uses. */
  userRoleIds: number[];
  /** The bulk job attaching this file, recorded on its asset.upload audit entry. */
  bulkJobId?: number | null;
  fileInBinder?: () => Promise<{
    binder_id: number;
    binder_name: string;
    binder_section_id?: number;
    binder_section_name?: string;
    binder_section_number?: string | null;
  }>;
  log: {
    warn: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
  };
}

export function attachContextFromRequest(req: Request, userId: number, userRoleIds: number[]): AttachContext {
  return {
    ...actorFromRequest(req),
    userId,
    tdb: req.tenantDb!,
    userRoleIds,
    log: req.log,
  };
}

export async function attachAssetToDocument(
  ctx: AttachContext,
  doc: DocumentRow,
  file: AttachableFile | undefined,
): Promise<AttachAssetResult> {
  const { userId, userRoleIds } = ctx;
  // CMS-79: this route creates a NEW, distinct asset — deliberately separate
  // from handleNewVersion (POST /assets/:id/versions). New-version uploads are
  // initiator-only and remain the sanctioned way to update content once the
  // document has been submitted for review ("new version will be there").
  if (doc.assets_locked === 1) {
    throw new AssetAttachError(403, { error: "assets_locked_after_review" });
  }
  const existingAssetCount = (await ctx.tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM assets WHERE document_id = ?",
    [doc.id],
  ))?.n ?? 0;
  if (existingAssetCount >= 1) {
    throw new AssetAttachError(409, { error: "one_asset_limit" });
  }

  if (!file) throw new AssetAttachError(400, { error: "file is required" });

  const declaredExt = extFromName(file.originalname);
  if (!isExtensionAllowed(declaredExt)) {
    throw new AssetAttachError(415, {
      error: `Unsupported file type ".${declaredExt}". Allowed: ${[...ALLOWED_EXTENSIONS].sort().join(", ")}`,
    });
  }

  // Magic-byte sniff. For formats with a reliable signature, the detected ext
  // must be in the expected set; for Tier 3 plain-text/proprietary-binary
  // formats with no reliable signature, expectedDetectedExts() returns null
  // and we accept on extension alone (Tier 3 is download-only — a wrong file
  // will, at worst, fail to open in the user's desktop app).
  const expected = expectedDetectedExts(declaredExt);
  if (expected !== null) {
    const detected = await detectFileExt(file);
    if (!detected || !expected.has(detected)) {
      throw new AssetAttachError(415, {
        error: `File content does not match extension (claimed .${declaredExt}, detected ${detected ?? "unknown"})`,
      });
    }
  }

  // Step 18: explicit versioning. New asset uploads always create v1 of a new
  // family (root_asset_id == own id). To upload a new version of an existing
  // asset, the client must call POST /assets/:id/versions (see below).
  const assetVersion = 1;

  const mime = EXTENSION_TO_MIME[declaredExt] ?? "application/octet-stream";
  const tier = tierForExt(declaredExt);

  // Step 29: duplicate detection — fingerprint the bytes and check the tenant's
  // existing assets BEFORE saving. Advisory only (best-effort, never throws);
  // the upload always proceeds regardless of detection outcome.
  const { fingerprint, warnings } = await safeDetectDuplicates(
    ctx, file, mime, userRoleIds, userId, [],
  );

  // Resolve the storage driver from the tenant's CURRENT provider setting;
  // driver.provider (what was actually resolved, incl. local fallback) is
  // stamped onto the row so reads always know where the bytes live.
  const driver = await getStorageDriver(ctx.tenantId, ctx.tdb);

  // Align asset version with the document's current version_major/minor
  // (shared counter, see bumpDocumentVersionForAsset) instead of always
  // defaulting to 0.1 -- the document may already be ahead if its data was
  // edited before the first file was attached.
  const currentVersion = await ctx.tdb.get<{ major_version: number; minor_version: number }>(
    "SELECT major_version, minor_version FROM document_versions WHERE id = ?",
    [doc.current_version_id],
  );

  let row: AssetRow;
  try {
    row = await withTransaction(async (tx) => {
      // withTransaction yields a raw Db — wrap so tenant_id is injected on INSERT.
      const tdb = getTenantDb(tx, ctx.tenantId);
      const ins = await tdb.run(
        `INSERT INTO assets
           (document_id, document_version_id, file_name, mime_type, file_path, file_size,
            asset_version, version_major, version_minor, uploaded_by, conversion_status, storage_provider)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
        [
          doc.id, doc.current_version_id, file.originalname, mime,
          file.size, assetVersion,
          currentVersion?.major_version ?? 0, currentVersion?.minor_version ?? 1,
          userId,
          tier === "tier2" ? "pending" : "not_applicable",
          driver.provider,
        ],
      );
      const assetId = Number(ins.lastInsertRowid);
      const relPath = relativeAssetPath(ctx.tenantId, doc.id, assetId, declaredExt);
      // v1 of a family: set root_asset_id = own id IMMEDIATELY after INSERT —
      // a row with NULL root_asset_id would be invisible to the
      // latest-per-family list query.
      await tdb.run(
        "UPDATE assets SET root_asset_id = ?, file_path = ? WHERE id = ?",
        [assetId, relPath, assetId],
      );
      const inserted = await tdb.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [assetId]);
      if (!inserted) throw new Error("failed to load inserted asset");
      return inserted;
    });
  } catch (e) {
    throw new AssetAttachError(500, { error: (e as Error).message });
  }

  try {
    await writeUploadedFile(driver, row.file_path, file);
  } catch (e) {
    // Compensate: remove the orphan DB row so a failed byte write never
    // leaves a phantom asset.
    try { await ctx.tdb.run("DELETE FROM assets WHERE id = ?", [row.id]); } catch { /* ignore */ }
    ctx.log.error({ err: e, assetId: row.id }, "asset byte write failed; row rolled back");
    throw new AssetAttachError(500, { error: "file_write_failed" });
  }
  // M12: the document has its file, so it is no longer an Upload multiple
  // document waiting for one (never discarded or cleaned up from now on).
  await ctx.tdb.run(
    "UPDATE documents SET pending_upload = false WHERE id = ? AND pending_upload", [doc.id],
  );
  await recordUploadForScan(rawDb, ctx.tenantId, row.id, driver);

  // Persist the fingerprint AFTER the asset is durably committed — best-effort,
  // so a fingerprint failure never affects the already-saved upload.
  // Awaited (it never throws) so the content hash is on record before the
  // caller moves on: the bulk upload's duplicate check (M1) reads it for the
  // next row and the next upload, which a fire-and-forget insert would race.
  await safeInsertFingerprint(ctx, row.id, fingerprint, file.originalname, file.size, mime);

  const similarityWarnings = await safeRunDamPipeline(ctx, row.id, file, mime);
  let binderContext;
  let binderFilingError: string | undefined;
  if (ctx.fileInBinder) {
    try {
      binderContext = await ctx.fileInBinder();
    } catch (e) {
      ctx.log.error({ err: e, assetId: row.id }, "asset uploaded but binder filing failed");
      binderFilingError = e instanceof BinderValidationError ? e.message : "The binder could not be updated.";
    }
  }

  // CMS-83: audit the upload after the row + bytes are both durably
  // committed, mirroring the delete/download audit placement above.
  auditAsActor(ctx, doc, "asset.upload", {
    module: "assets",
    targetType: "asset",
    targetId: row.id,
    entityType: "asset",
    entityId: String(row.id),
    entityLabel: `${doc.document_number} — ${row.file_name}`,
    after: {
      document_id: doc.id,
      document_number: doc.document_number,
      file_name: row.file_name,
      mime_type: row.mime_type,
      file_size: row.file_size,
      ...(ctx.bulkJobId ? { bulk_job_id: ctx.bulkJobId } : {}),
      ...(doc.pending_upload && doc.upload_batch_id != null ? { upload_batch_id: doc.upload_batch_id } : {}),
      ...binderContext,
    },
    fieldChanges: [{ field: "file", old: null, new: row.file_name }],
  });

  // Tier 2 — kick off background conversion. Returns immediately; runner
  // flips conversion_status to 'completed' / 'failed' / 'unavailable'.
  if (tier === "tier2") {
    triggerOfficeConversion(ctx.tenantId, row.id);
    // Reload so the response reflects 'pending' (or 'unavailable' if soffice
    // isn't installed — the runner sets that synchronously).
    const reloaded = await ctx.tdb.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [row.id]);
    if (!reloaded) throw new AssetAttachError(500, { error: "asset_reload_failed" });
    row = reloaded;
  }

  void logActivity(rawDb, {
    tenantId: ctx.tenantId,
    eventType: "asset_uploaded",
    actorUserId: ctx.userId,
    documentId: row.document_id ?? null,
    eventData: { asset_id: row.id, file_name: row.file_name, version: `${row.version_major}.${row.version_minor}` },
  });
  return { asset: row, duplicateWarnings: warnings, similarityWarnings, binderFilingError };
}

// ---------------------------------------------------------------------------
// The DOCUMENT-LEVEL authorisation ladder every asset-attaching route must run.
//
// attachAssetToDocument deliberately does NOT contain these checks (see its
// header): they are the caller's job. This function is that job, written once.
// It is exported because there is now more than one route that attaches an
// asset to a document — the single-file upload below, and the Canva
// "Save to CMS" import (routes/canva.ts, Roadmap #50) — and a second hand-
// written copy of a four-rung security ladder is how the two drift apart.
//
// attachAssetBlockFor is the ladder itself, request-free, so a background job
// (the web capture, routes/web-capture.ts) re-runs exactly the same checks
// when it attaches. blockedFromAttachingAsset is the HTTP wrapper: it returns
// TRUE when it has already answered on `res` and the caller must stop. The
// status codes and bodies are exactly those handleUpload returned before this
// was extracted, so no route's observable behaviour changed.
// ---------------------------------------------------------------------------
export async function attachAssetBlockFor(
  tdb: TenantDb,
  tenantId: number,
  doc: DocumentRow,
  userId: number,
  userRoleIds: number[],
): Promise<AttachBlock | null> {
  if (!(await canRead(tdb, userRoleIds, doc, userId))) return { status: 403, body: { error: "forbidden" } };
  // A held document is frozen — new evidence must not be attached to it.
  const hold = await legalHoldBlock(tenantId, doc.id);
  if (hold) return hold;
  if (await isDocumentLocked(tdb, doc)) return { status: 403, body: { error: "document_locked" } };
  if (!(await canWriteDocument(tdb, doc, userId))) {
    return { status: 403, body: { error: "no_write_permission_on_current_stage" } };
  }
  return null;
}

export async function blockedFromAttachingAsset(
  req: Request,
  res: Response,
  doc: DocumentRow,
  userId: number,
  userRoleIds: number[],
): Promise<boolean> {
  const block = await attachAssetBlockFor(req.tenantDb!, req.tenantId!, doc, userId, userRoleIds);
  if (!block) return false;
  res.status(block.status).json(block.body);
  return true;
}

// ---------------------------------------------------------------------------
// POST /documents/:id/assets — upload (Tier 1/2/2.5/3)
// ---------------------------------------------------------------------------
async function handleUpload(req: Request, res: Response): Promise<void> {
  const doc = await loadDocOrFail(req, res); if (!doc) return;

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (await blockedFromAttachingAsset(req, res, doc, userId, userRoleIds)) return;

  const file = (req as Request & { file?: Express.Multer.File }).file;
  try {
    const ctx = attachContextFromRequest(req, userId, userRoleIds);
    if (req.body?.binder_id !== undefined) {
      const binderId = Number(req.body.binder_id);
      if (!Number.isSafeInteger(binderId) || binderId < 1) {
        res.status(400).json({ error: "invalid_binder_id" }); return;
      }
      const access = await resolveBinderAccess(ctx.tdb, userId);
      await assertBinderVisible(ctx.tdb, access, binderId);
      if (!(await getBinder(ctx.tdb, binderId))) {
        res.status(404).json({ error: "binder_not_found", message: "That binder does not exist." }); return;
      }
      await assertBinderUnlocked(ctx.tdb, binderId);
      const { effectiveRoleIds } = await resolveEffectiveRoles(ctx.tdb, userId);
      ctx.fileInBinder = async () => {
        const { created, destination, root } = await withTransaction(async (tx) => {
          const tdb = getTenantDb(tx, ctx.tenantId);
          await assertBinderVisible(tdb, access, binderId);
          const destination = await getBinder(tdb, binderId);
          if (!destination) throw new BinderValidationError("binder_not_found", "Binder not found.");
          const chain = await ancestorChain(tdb, binderId);
          const root = await getBinder(tdb, chain[chain.length - 1]!);
          if (!root) throw new BinderValidationError("binder_not_found", "Binder not found.");
          const created = await addDocumentToBinder(tdb, {
            binderId, documentId: doc.id, addedBy: userId, userRoleIds: effectiveRoleIds,
          });
          return { created, destination, root };
        });
        if (created) {
          await auditBinderMembership(rawDb, {
            actorId: userId, tenantId: ctx.tenantId, ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
          }, {
            action: "document.binder.add_document", binderId, documentId: doc.id,
          });
          void notifyBinderMembershipChange(rawDb, ctx.tenantId, {
            change: "filed", documentId: doc.id, binderId, actorId: userId,
          }).catch((err) => ctx.log.error({ err, binderId }, "binder filing notification failed"));
        }
        return {
          binder_id: root.id,
          binder_name: root.name,
          ...(destination.id !== root.id ? {
            binder_section_id: destination.id,
            binder_section_name: destination.name,
            binder_section_number: destination.section_number,
          } : {}),
        };
      };
    }
    const result = await attachAssetToDocument(ctx, doc, file);
    res.status(201).json({
      asset: result.asset,
      duplicateWarnings: result.duplicateWarnings,
      similarityWarnings: result.similarityWarnings,
      binderFilingError: result.binderFilingError,
    });
  } catch (e) {
    if (e instanceof AssetAttachError) { res.status(e.status).json(e.body); return; }
    if (e instanceof BinderValidationError) {
      const status = e.code === "binder_not_found" ? 404 : e.code === "binder_forbidden" ? 403 : 409;
      res.status(status).json({ error: e.code, message: e.message }); return;
    }
    throw e;
  }
}
router.post(
  "/documents/:id/assets",
  uploadWithTenantLimit,
  (req, res, next) => { handleUpload(req, res).catch(next); },
);

// ---------------------------------------------------------------------------
// POST /documents/:id/assets/check-duplicate — fingerprint a candidate file and
// report potential duplicates WITHOUT saving anything. Lets the UI warn the
// user on file-select, before committing the upload. (Step 29)
// ---------------------------------------------------------------------------
async function handleCheckDuplicate(req: Request, res: Response): Promise<void> {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }

  const declaredExt = extFromName(file.originalname);
  const mime = EXTENSION_TO_MIME[declaredExt] ?? "application/octet-stream";
  const { warnings } = await safeDetectDuplicates(helperCtx(req), file, mime, userRoleIds, userId, []);
  res.json({ duplicateWarnings: warnings });
}
router.post(
  "/documents/:id/assets/check-duplicate",
  uploadWithTenantLimit,
  (req, res, next) => { handleCheckDuplicate(req, res).catch(next); },
);

// multer error handler — catch 413 and 415 nicely
router.use((err: unknown, req: Request, res: Response, next: (e?: unknown) => void) => {
  if (err && typeof err === "object" && (err as { code?: string }).code === "LIMIT_FILE_SIZE") {
    // Quote the tenant's configured limit, not a hardcoded number.
    const mb = req.maxUploadMb ?? DEFAULT_MAX_UPLOAD_MB;
    res.status(413).json({
      error: `File exceeds the ${mb} MB upload limit for your organisation.`,
      max_upload_mb: mb,
    });
    return;
  }
  next(err);
});

// ---------------------------------------------------------------------------
// POST /assets/filename-check — CMS-250: before a batch upload starts, which of
// these file names already exist on a document of this brand? Advisory only.
// See services/filenameClash.ts.
//   body: { brand_id: number, file_names: string[] }  (at most 100 names)
//   200:  { matches: [{ file_name, documents: [{ id, document_number, title }] }] }
// ---------------------------------------------------------------------------
router.post("/assets/filename-check", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { brand_id?: unknown; file_names?: unknown };
  const brandId = Number(body.brand_id);
  const names = Array.isArray(body.file_names)
    ? body.file_names.filter((n): n is string => typeof n === "string")
    : null;
  if (!Number.isInteger(brandId) || brandId <= 0) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  if (!names || names.length > MAX_FILENAME_CHECK) {
    res.status(400).json({ error: "invalid_file_names", max: MAX_FILENAME_CHECK }); return;
  }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  const matches = await findFilenameClashes(req.tenantDb!, brandId, names, async (id) => {
    const d = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
    return d && (await canRead(req.tenantDb!, userRoleIds, d, userId))
      ? { id: d.id, document_number: d.document_number, title: d.title }
      : null;
  });
  res.json({ matches });
});

// ---------------------------------------------------------------------------
// GET /documents/:id/assets — list
// ---------------------------------------------------------------------------
router.get("/documents/:id/assets", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // Step 18: default returns only the LATEST version of each asset family
  // (one row per root_asset_id, the one with the highest asset_version). The
  // version_count column tells the UI whether to render the "history" affordance.
  const rows = await req.tenantDb!.all<
    AssetRow & {
      uploaded_by_name: string | null; annotation_count: number; open_annotation_count: number;
      version_count: number;
    }
  >(
    `SELECT a.*,
            (SELECT name FROM users WHERE id = a.uploaded_by) AS uploaded_by_name,
            (SELECT COUNT(*) FROM annotations an WHERE an.asset_id = a.id) AS annotation_count,
            (SELECT COUNT(*) FROM annotations an WHERE an.asset_id = a.id AND an.status = 'open') AS open_annotation_count,
            (SELECT COUNT(*) FROM assets v WHERE v.root_asset_id = a.root_asset_id) AS version_count
       FROM assets a
      WHERE a.document_id = ?
        AND a.asset_version = (
          SELECT MAX(asset_version) FROM assets v2 WHERE v2.root_asset_id = a.root_asset_id
        )
      ORDER BY a.uploaded_at DESC, a.id DESC`,
    [doc.id],
  );
  res.json(rows);
});

// ---------------------------------------------------------------------------
// GET /assets/:id/versions — list every version in the family (newest first).
// Used by the version history popover and the side-by-side comparison picker.
// ---------------------------------------------------------------------------
router.get("/assets/:id/versions", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const root = asset.root_asset_id ?? asset.id;
  const rows = await req.tenantDb!.all<
    AssetRow & { uploaded_by_name: string | null; annotation_count: number; open_annotation_count: number }
  >(
    `SELECT a.*,
            (SELECT name FROM users WHERE id = a.uploaded_by) AS uploaded_by_name,
            (SELECT COUNT(*) FROM annotations an WHERE an.asset_id = a.id) AS annotation_count,
            (SELECT COUNT(*) FROM annotations an WHERE an.asset_id = a.id AND an.status = 'open') AS open_annotation_count
       FROM assets a
      WHERE a.root_asset_id = ?
      ORDER BY a.asset_version DESC, a.id DESC`,
    [root],
  );
  res.json(rows);
});

// ---------------------------------------------------------------------------
// GET /assets/:id — single asset metadata (Asset Page View). Same read gates
// as /assets/:id/file: canRead on the parent document, plus the external
// designer assignment gate. Returns the same enriched row shape as the
// document assets list.
// ---------------------------------------------------------------------------
router.get("/assets/:id", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner &&
      !(await externalDesignerCanAccess(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const row = await req.tenantDb!.get<
    AssetRow & {
      uploaded_by_name: string | null; annotation_count: number; open_annotation_count: number;
      version_count: number;
    }
  >(
    `SELECT a.*,
            (SELECT name FROM users WHERE id = a.uploaded_by) AS uploaded_by_name,
            (SELECT COUNT(*) FROM annotations an WHERE an.asset_id = a.id) AS annotation_count,
            (SELECT COUNT(*) FROM annotations an WHERE an.asset_id = a.id AND an.status = 'open') AS open_annotation_count,
            (SELECT COUNT(*) FROM assets v WHERE v.root_asset_id = a.root_asset_id) AS version_count
       FROM assets a
      WHERE a.id = ?`,
    [asset.id],
  );
  res.json(row);
});

// ---------------------------------------------------------------------------
// POST /assets/:id/versions — upload a NEW version of an existing asset family
// (Step 18). The new row reuses the family's root_asset_id; asset_version =
// MAX(asset_version)+1. Must be the same extension as the family (so v2 of
// a PDF must be a PDF — switching tiers mid-family would break the watermark
// + annotation lineage). The new version starts unlocked even if older
// versions were watermarked at approval; the engine watermarks the current
// (latest) version of each family when an approving transition fires.
// ---------------------------------------------------------------------------
async function handleNewVersion(req: Request, res: Response): Promise<void> {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await blockedByLegalHold(req, res, doc.id)) return;
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  // Only the document initiator (created_by) may upload a new asset version.
  // Stage reviewers with write access can edit other fields / annotate, but
  // must not replace asset binaries.
  if (doc.created_by !== userId) {
    res.status(403).json({ error: "only_initiator_can_upload_new_version" }); return;
  }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }

  const declaredExt = extFromName(file.originalname);
  const familyExt = extFromName(asset.file_name);
  if (declaredExt !== familyExt) {
    res.status(400).json({
      error: `New version must keep the original extension (.${familyExt}); got .${declaredExt}`,
    });
    return;
  }
  if (!isExtensionAllowed(declaredExt)) {
    res.status(415).json({
      error: `Unsupported file type ".${declaredExt}". Allowed: ${[...ALLOWED_EXTENSIONS].sort().join(", ")}`,
    });
    return;
  }
  const expected = expectedDetectedExts(declaredExt);
  if (expected !== null) {
    const detected = await detectFileExt(file);
    if (!detected || !expected.has(detected)) {
      res.status(415).json({
        error: `File content does not match extension (claimed .${declaredExt}, detected ${detected ?? "unknown"})`,
      });
      return;
    }
  }

  const rootId = asset.root_asset_id ?? asset.id;
  const maxRow = await req.tenantDb!.get<{ max_v: number | null }>(
    "SELECT MAX(asset_version) AS max_v FROM assets WHERE root_asset_id = ?",
    [rootId],
  );
  const nextVersion = (maxRow?.max_v ?? 0) + 1;

  const mime = EXTENSION_TO_MIME[declaredExt] ?? "application/octet-stream";
  const tier = tierForExt(declaredExt);

  // Step 29: duplicate detection. Exclude the entire family being versioned so
  // a new version is never flagged as a duplicate of its own prior versions.
  const familyIds = (await req.tenantDb!.all<{ id: number }>(
    "SELECT id FROM assets WHERE root_asset_id = ?", [rootId],
  )).map((r) => r.id);
  const { fingerprint, warnings } = await safeDetectDuplicates(
    helperCtx(req), file, mime, userRoleIds, userId, familyIds,
  );

  const driver = await getStorageDriver(req.tenantId!, req.tenantDb!);

  let row: AssetRow;
  try {
    row = await withTransaction(async (tx) => {
      // withTransaction yields a raw Db — wrap so tenant_id is injected on INSERT.
      const tdb = getTenantDb(tx, req.tenantId!);
      // Regulated major.minor: a new version is a MINOR bump off the
      // document's shared version counter (0.1 -> 0.2, or 1.0 -> 1.1
      // post-approval) -- the major only advances on approval promotion
      // (see the approval-transition route, assetWatermarkRunner.ts).
      const { versionId: newDocVersionId, major: nextMajor, minor: nextMinor } = await bumpDocumentVersionForAsset(
        tdb, doc.id, userId, "New file version uploaded",
      );
      const ins = await tdb.run(
        `INSERT INTO assets
           (document_id, document_version_id, file_name, mime_type, file_path, file_size,
            asset_version, version_major, version_minor, uploaded_by, conversion_status, root_asset_id, storage_provider)
         VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          doc.id, newDocVersionId, file.originalname, mime,
          file.size, nextVersion, nextMajor, nextMinor, userId,
          tier === "tier2" ? "pending" : "not_applicable",
          rootId,
          driver.provider,
        ],
      );
      const assetId = Number(ins.lastInsertRowid);
      const relPath = relativeAssetPath(req.tenantId!, doc.id, assetId, declaredExt);
      await tdb.run("UPDATE assets SET file_path = ? WHERE id = ?", [relPath, assetId]);
      const inserted = await tdb.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [assetId]);
      if (!inserted) throw new Error("failed to load inserted asset");
      return inserted;
    });
  } catch (e) { res.status(500).json({ error: (e as Error).message }); return; }

  try {
    await writeUploadedFile(driver, row.file_path, file);
  } catch (e) {
    try { await req.tenantDb!.run("DELETE FROM assets WHERE id = ?", [row.id]); } catch { /* ignore */ }
    req.log.error({ err: e, assetId: row.id }, "asset byte write failed; row rolled back");
    res.status(500).json({ error: "file_write_failed" });
    return;
  }
  await recordUploadForScan(rawDb, req.tenantId!, row.id, driver);

  // Best-effort, post-commit (see handleUpload) — never affects the saved asset.
  safeInsertFingerprint(helperCtx(req), row.id, fingerprint, file.originalname, file.size, mime);

  const similarityWarnings = await safeRunDamPipeline(helperCtx(req), row.id, file, mime, true);

  // Best-effort: flag any translations of this document as needing a
  // refresh (Translation Management, Feature 4) — never affects the upload.
  // This is the single existing choke point for "a document's content
  // changed, bump its version" (bumpDocumentVersionForAsset has exactly one
  // call site, here), so it's the one place propagation is hooked in rather
  // than every possible document-mutation route.
  try {
    await propagateSourceDocumentUpdate(req.tenantDb!, doc.id, `New file version uploaded (${row.file_name})`);
  } catch (e) {
    req.log.error({ err: e, documentId: doc.id }, "translation propagation failed");
  }

  // CMS-98: audit the new-version upload the same way handleUpload audits a
  // family's first version — this endpoint was missing it entirely, so
  // uploading v2+ left no system_audit_log trail.
  auditOnDocument(req, doc, "asset.upload", {
    module: "assets",
    targetType: "asset",
    targetId: row.id,
    entityType: "asset",
    entityId: String(row.id),
    entityLabel: `${doc.document_number} — ${row.file_name}`,
    after: {
      document_id: doc.id,
      document_number: doc.document_number,
      file_name: row.file_name,
      mime_type: row.mime_type,
      file_size: row.file_size,
      asset_version: row.asset_version,
      version_major: row.version_major,
      version_minor: row.version_minor,
    },
    fieldChanges: [{
      field: "version",
      old: null,
      new: `${row.version_major}.${row.version_minor} (${row.file_name})`,
    }],
  });

  if (tier === "tier2") {
    triggerOfficeConversion(req.tenantId!, row.id);
    const reloaded = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [row.id]);
    if (!reloaded) {
      res.status(500).json({ error: "asset_reload_failed" });
      return;
    }
    row = reloaded;
  }
  void logActivity(rawDb, {
    tenantId: req.tenantId!,
    eventType: "asset_uploaded",
    actorUserId: req.session.userId ?? null,
    documentId: row.document_id ?? null,
    eventData: { asset_id: row.id, file_name: row.file_name, version: `${row.version_major}.${row.version_minor}` },
  });
  res.status(201).json({ asset: row, duplicateWarnings: warnings, similarityWarnings });
}
router.post(
  "/assets/:id/versions",
  uploadWithTenantLimit,
  (req, res, next) => { handleNewVersion(req, res).catch(next); },
);

// ---------------------------------------------------------------------------
// GET /assets/:id/file — stream original / watermarked / converted
//
// Selection rules:
//   Tier 1 (pdf/image): is_locked -> watermarked; else original.
//   Tier 2 (Office):   is_locked  -> converted_watermarked PDF;
//                      conversion_status='completed' -> converted PDF;
//                      otherwise the original Office bytes (browser will save).
//   Tier 2.5/3:        always original.
//
// ?variant=original forces the original bytes (used by AssetsTab "Download
// source" so Designers can grab the un-converted Office/Adobe source).
//
// Video/audio get Range-request handling so HTML5 <video>/<audio> can seek.
// ---------------------------------------------------------------------------
async function handleAssetFile(req: Request, res: Response): Promise<void> {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;

  // A standalone library asset (DAM, migration 044) has document_id NULL — there is
  // no parent document to load or to gate on. It is visible to every signed-in user
  // of the tenant, exactly like the DAM search that lists it; rights-checked source
  // downloads go through /api/dam/assets/:id/download, not here.
  const doc = asset.document_id == null
    ? null
    : await req.tenantDb!.get<DocumentRow>(
        "SELECT * FROM documents WHERE id = ?", [asset.document_id],
      );
  if (asset.document_id != null && !doc) { res.status(404).json({ error: "not_found" }); return; }
  if (asset.deleted_at) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (doc && !(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const blocked = malwareBlock(asset);
  if (blocked) { res.status(403).json(blocked); return; }

  // F1 — designer access model:
  //  - External Designers may only touch files on their assigned documents.
  //  - ALL designer-only users (internal and external) are blocked from
  //    downloading source/original bytes UNLESS they uploaded the asset
  //    themselves ("can download their own uploaded assets only").
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (doc && designerCtx.isExternalDesigner &&
      !(await externalDesignerCanAccess(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const ext = extFromName(asset.file_name);
  const tier = tierForExt(ext);
  const wantOriginal = req.query.variant === "original";

  if (wantOriginal && designerCtx.isDesignerOnly && asset.uploaded_by !== userId) {
    res.status(403).json({ error: "designer_source_download_blocked" }); return;
  }

  // Step 16: Block ALL file downloads (not just source) from expired documents.
  // This guard runs before the per-variant gates so it applies uniformly to
  // original bytes, converted PDFs, and Tier-3 (download-only) assets.
  if (doc) {
    const dExp = doc as unknown as { expires_at?: string | null };
    if (dExp.expires_at && new Date(dExp.expires_at) < new Date()) {
      res.status(403).json({ error: "document_expired" }); return;
    }
  }

  // Source-download permission gate (Step 15: download permission model).
  // When the tenant has restrict_source_download=1 (default), only the
  // document creator (Initiator) can download the source file. All other
  // users need an approved, non-expired download_request to proceed.
  if (wantOriginal) {
    const tenantSettings = await req.tenantDb!.get<{ restrict_source_download: number }>(
      "SELECT restrict_source_download FROM tenant_settings",
      [],
    );
    // Default to restricted when no settings row exists yet.
    const restricted = !tenantSettings || tenantSettings.restrict_source_download !== 0;
    // A library asset has no document and no download_requests flow here: its
    // rights-checked source downloads live at /api/dam/assets/:id/download.
    // The uploader may always re-fetch their own bytes.
    if (restricted && !doc && asset.uploaded_by !== userId) {
      res.status(403).json({ error: "download_access_required" }); return;
    }
    // F1: the user who uploaded the asset already possessed the source bytes —
    // let them re-download their own upload without an approval request.
    if (restricted && doc && doc.created_by !== userId && asset.uploaded_by !== userId) {
      // CMS-74: a request grants access to the ONE asset it was raised for.
      // asset_id IS NULL is the legacy document-wide grant, grandfathered from
      // before this asset scoping existed — it still covers every asset on the
      // document, but only until it expires; every new request is asset-scoped.
      const approvedReq = await req.tenantDb!.get<{ id: number }>(
        `SELECT id FROM download_requests
         WHERE document_id = ? AND requester_id = ? AND status = 'approved'
         AND (asset_id = ? OR asset_id IS NULL)
         AND (expires_at IS NULL OR expires_at::timestamptz > now())`,
        [doc.id, userId, asset.id],
      );
      if (!approvedReq) {
        // Distinguish: expired (had access, window closed) vs never-granted
        const expiredReq = await req.tenantDb!.get<{ id: number }>(
          `SELECT id FROM download_requests
           WHERE document_id = ? AND requester_id = ? AND status = 'approved'
           AND (asset_id = ? OR asset_id IS NULL)
           AND expires_at IS NOT NULL AND expires_at::timestamptz <= now()
           ORDER BY expires_at DESC LIMIT 1`,
          [doc.id, userId, asset.id],
        );
        if (expiredReq) {
          res.status(403).json({ error: "download_access_expired" }); return;
        }
        res.status(403).json({ error: "download_access_required" }); return;
      }
    }
  }

  let relPath: string;
  let mime: string;
  let dispositionInline = true;

  if (wantOriginal) {
    relPath = asset.file_path;
    mime = asset.mime_type;
    // Original Office/Adobe/archive bytes -> download.
    dispositionInline = tier === "tier1" || tier === "tier2_5_video" || tier === "tier2_5_audio";
  } else if (tier === "tier2") {
    // Office: serve the watermarked-converted PDF once locked (approved).
    // Fail closed: a locked (approved) Tier-2 asset with NO watermarked file
    // (watermark failed or conversion never completed) must never fall back
    // to the unwatermarked converted PDF or raw original — 409 until an
    // operator re-runs the watermark.
    if (asset.is_locked === 1) {
      if (!asset.watermarked_file_path) {
        res.status(409).json({ error: "watermark_pending" }); return;
      }
      relPath = asset.watermarked_file_path;
      mime = "application/pdf";
    } else if (asset.conversion_status === "completed" && asset.converted_pdf_path) {
      relPath = asset.converted_pdf_path;
      mime = "application/pdf";
    } else {
      relPath = asset.file_path;
      mime = asset.mime_type;
      dispositionInline = false;
    }
  } else if (tier === "tier1") {
    // Fail closed (same as Tier 2): locked without a watermarked file → 409.
    if (asset.is_locked === 1) {
      if (!asset.watermarked_file_path) {
        res.status(409).json({ error: "watermark_pending" }); return;
      }
      relPath = asset.watermarked_file_path;
      mime = EXTENSION_TO_MIME[extFromName(asset.watermarked_file_path)] ?? asset.mime_type;
    } else {
      relPath = asset.file_path;
      mime = asset.mime_type;
    }
  } else if (tier === "tier2_5_video" || tier === "tier2_5_audio") {
    relPath = asset.file_path;
    mime = asset.mime_type;
  } else if (tier === "tier_html") {
    relPath = asset.file_path;
    mime = "text/html";
    dispositionInline = true;
  } else {
    // Tier 3 — always serve original, force download.
    relPath = asset.file_path;
    mime = asset.mime_type;
    dispositionInline = false;
  }
  // Library assets: a grid thumbnail is served from the small generated
  // rendition when one exists, not from the multi-MB original.
  let provider = asset.storage_provider;
  if (!doc && req.query.thumb === "1" && !wantOriginal) {
    const renditions = await req.tenantDb!.all<{ code: string; file_path: string; format: string | null; storage_provider: string | null }>(
      `SELECT p.code, r.file_path, r.format, r.storage_provider
         FROM asset_renditions r
         JOIN rendition_profiles p ON p.id = r.profile_id
        WHERE r.source_asset_id = ? AND p.code IN ('web', 'thumbnail')
        ORDER BY r.id DESC`,
      [asset.id],
    );
    // 'web' (1200 px) also serves the detail panel sharply; 'thumbnail' (150 px) is the fallback.
    const thumbRow = renditions.find((r) => r.code === "web") ?? renditions[0];
    if (thumbRow) {
      relPath = thumbRow.file_path;
      mime = EXTENSION_TO_MIME[thumbRow.format ?? ""] ?? mime;
      provider = thumbRow.storage_provider ?? provider;
    }
  }

  // Resolve where THIS asset's bytes actually live (per-asset provider,
  // stamped at upload — survives later tenant-level provider switches).
  // All variants of an asset live on the same backend as the original.
  const absPath = path.join(UPLOADS_ROOT, relPath);
  let s3Buf: Buffer | null = null;
  if (provider === "s3") {
    try {
      const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, "s3");
      s3Buf = await driver.read(relPath);
    } catch (e) {
      req.log.warn({ err: e, assetId: asset.id, relPath }, "s3 asset read failed");
      res.status(404).json({ error: "file_missing" }); return;
    }
  } else if (!fs.existsSync(absPath)) {
    res.status(404).json({ error: "file_missing" }); return;
  }

  // Fix 5: audit the download AFTER every gate has passed and the file has
  // been confirmed to exist — the row records an actual (about-to-be) served file.
  // CMS-93: this ONE endpoint also serves decorative row/grid thumbnails
  // (AssetsTab, DocThumbnail), which load independently of any real "the
  // user opened/viewed this file" action -- auditing every thumbnail hit
  // triples up the trail for a single genuine view. Callers rendering a
  // thumbnail pass ?thumb=1 to opt out; the real viewer (AssetPreviewModal /
  // AssetPageView) and explicit downloads never set it, so they still audit.
  // CMS-93 (part 2): "View & Annotate" renders the file INLINE in the
  // browser (dispositionInline=true) -- that's a view, not a download, and
  // the audit trail must say so. Only a genuine attachment response
  // (dispositionInline=false: explicit "Download source" links, Tier-3
  // source files, unconverted Tier-2 fallback) is actually a download.
  if (req.query.thumb !== "1" && doc) {
    auditOnDocument(req, doc, dispositionInline ? "asset.view" : "asset.download", {
      module: "assets",
      targetType: "asset",
      targetId: asset.id,
      entityType: "asset",
      entityId: String(asset.id),
      entityLabel: `${doc.document_number} — ${asset.file_name}`,
      after: {
        document_id: doc.id,
        document_number: doc.document_number,
        file_name: asset.file_name,
        variant: wantOriginal ? "original" : "rendered",
      },
    });
  }

  res.setHeader("Content-Type", mime);
  res.setHeader(
    "Content-Disposition",
    `${dispositionInline ? "inline" : "attachment"}; filename="${encodeURIComponent(asset.file_name)}"`,
  );
  res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
  res.setHeader("Accept-Ranges", "bytes");

  const totalSize = s3Buf ? s3Buf.length : fs.statSync(absPath).size;
  const range = req.headers.range;

  // HTTP Range support — required for HTML5 video/audio seeking; harmless
  // for PDFs/images (browser just doesn't send a Range).
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
      return;
    }
    // Reject the all-empty form `bytes=-` outright (architect §Range): regex
    // matches but both captures NaN bypassed the bounds check and could
    // throw inside createReadStream.
    if (m[1] === "" && m[2] === "") {
      res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
      return;
    }
    let start = m[1] === "" ? NaN : parseInt(m[1], 10);
    let end   = m[2] === "" ? NaN : parseInt(m[2], 10);
    if (Number.isNaN(start) && !Number.isNaN(end)) {
      // Suffix form `bytes=-N` — last N bytes. Cap N at totalSize.
      const suffix = Math.min(end, totalSize);
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else if (!Number.isNaN(start) && Number.isNaN(end)) {
      end = totalSize - 1;
    }
    if (
      !Number.isFinite(start) || !Number.isFinite(end) ||
      start > end || start < 0 || end >= totalSize
    ) {
      res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
      return;
    }
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    res.setHeader("Content-Length", String(end - start + 1));
    if (s3Buf) {
      res.send(s3Buf.subarray(start, end + 1));
    } else {
      fs.createReadStream(absPath, { start, end }).pipe(res);
    }
    return;
  }

  res.setHeader("Content-Length", String(totalSize));
  if (s3Buf) {
    res.send(s3Buf);
  } else if (totalSize > 4 * 1024 * 1024) {
    // Small files: simple buffer read. Large (video) files: stream.
    fs.createReadStream(absPath).pipe(res);
  } else {
    res.send(readAssetFile(absPath));
  }
}

router.get("/assets/:id/file", (req: Request, res: Response) => {
  handleAssetFile(req, res).catch((e) => {
    req.log.error({ err: e }, "asset file handler failed");
    if (!res.headersSent) res.status(500).json({ error: "internal_error" });
  });
});

// ---------------------------------------------------------------------------
// POST /assets/:id/convert — retry conversion (Tier 2 only)
// ---------------------------------------------------------------------------
router.post("/assets/:id/convert", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  if (!(await canWrite(req, doc, userId))) {
    res.status(403).json({ error: "no_write_permission_on_current_stage" }); return;
  }

  const ext = extFromName(asset.file_name);
  if (tierForExt(ext) !== "tier2") {
    res.status(400).json({ error: "asset is not an Office file" }); return;
  }
  if (asset.conversion_status === "completed") {
    res.status(409).json({ error: "asset already converted" }); return;
  }
  if (asset.conversion_status === "pending") {
    res.status(409).json({ error: "conversion already in progress" }); return;
  }

  triggerOfficeConversion(req.tenantId!, asset.id);
  const reloaded = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [asset.id]);
  res.json(reloaded);
});

// ---------------------------------------------------------------------------
// DELETE /assets/:id
// ---------------------------------------------------------------------------
router.delete("/assets/:id", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  // Step 18c — document-level lock takes precedence over asset-level lock so
  // callers get the consistent `document_locked` error on approved docs.
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  // CMS-79: once a document has ever left Draft, its asset(s) can never be
  // deleted, permanently — regardless of uploader or role. Correcting content
  // after that point goes through "Upload new version" instead.
  if (doc.assets_locked === 1) {
    res.status(403).json({ error: "assets_locked_after_review" }); return;
  }
  if (asset.is_locked === 1) {
    res.status(409).json({ error: "Cannot delete locked asset; was watermarked at approval" }); return;
  }
  // A legal hold on the asset — or on its owning document — outranks every
  // other permission: preserved evidence cannot be destroyed.
  if (await isUnderLegalHold(rawDb, req.tenantId!, "asset", asset.id)
      || await isUnderLegalHold(rawDb, req.tenantId!, "document", doc.id)) {
    res.status(423).json({ error: "legal_hold", message: "This asset is under an active legal hold." });
    return;
  }
  const userId = req.session.userId!;
  if (!(await canDeleteAsset(req, doc, asset, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  await req.tenantDb!.run("DELETE FROM assets WHERE id = ?", [asset.id]);
  // Fix 5: audit the deletion with a snapshot of the removed row.
  auditOnDocument(req, doc, "asset.delete", {
    module: "assets",
    targetType: "asset",
    targetId: asset.id,
    entityType: "asset",
    entityId: String(asset.id),
    entityLabel: `${doc.document_number} — ${asset.file_name}`,
    before: {
      document_id: doc.id,
      file_name: asset.file_name,
      file_path: asset.file_path,
      mime_type: asset.mime_type,
      uploaded_by: asset.uploaded_by,
    },
    fieldChanges: [{ field: "file", old: asset.file_name, new: null }],
  });
  // Best-effort byte cleanup on the backend the asset actually lives on
  // (per-asset provider). Fire-and-forget: the DB row is already gone.
  void (async () => {
    const drv = await getDriverForAsset(req.tenantId!, req.tenantDb!, asset.storage_provider);
    for (const rel of [asset.file_path, asset.watermarked_file_path, asset.converted_pdf_path]) {
      if (!rel) continue;
      try { await drv.delete(rel); } catch { /* ignore */ }
    }
  })().catch(() => { /* ignore */ });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Annotations (unchanged from 12A) ------------------------------------------
// ---------------------------------------------------------------------------
router.post("/assets/:id/annotations", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  // Step 18c — document lock supersedes asset-level lock so callers get the
  // consistent `document_locked` error on approved docs.
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  if (asset.is_locked === 1) {
    res.status(409).json({ error: "Asset is locked; annotations are read-only" }); return;
  }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (!(await canWrite(req, doc, userId)) && !(await canAnnotate(req, doc, userId))) {
    res.status(403).json({ error: "no_add_comment_permission" }); return;
  }

  const {
    page, x, y, comment, timestamp_seconds, time_range_end_seconds,
    annotation_type, geometry_json, color,
  } = req.body ?? {};
  const isVideo = asset.mime_type.startsWith("video/");
  const pageN = Number(page ?? 1);

  // Prompt 2 — annotation type. Defaults to 'comment' for full back-compat.
  const type = (annotation_type ?? "comment") as AnnotationType;
  if (!ANNOTATION_TYPES.includes(type)) {
    res.status(400).json({ error: "invalid annotation_type" }); return;
  }
  if (isVideo && type !== "comment") {
    res.status(400).json({ error: "only comment annotations are supported on video assets" }); return;
  }
  let colorN: string | null = null;
  if (color !== undefined && color !== null && color !== "") {
    if (typeof color !== "string" || !HEX_COLOR_RE.test(color)) {
      res.status(400).json({ error: "color must be a #rrggbb hex string" }); return;
    }
    colorN = color.toLowerCase();
  }
  // geometry_json may arrive as an object or a JSON string.
  let geomInput: unknown = geometry_json;
  if (typeof geomInput === "string") {
    try { geomInput = JSON.parse(geomInput); } catch { res.status(400).json({ error: "geometry_json is not valid JSON" }); return; }
  }
  const geom = validateGeometry(type, geomInput);
  if ("error" in geom) { res.status(400).json({ error: geom.error }); return; }

  // CMS-176: document_link introduces a new risk class no prior annotation
  // type had — a client-supplied foreign document ID. validateGeometry only
  // checked shape; verify the target actually exists in THIS tenant (a
  // cross-tenant id simply won't be found, tenantDb scopes the lookup) and
  // that the caller can read it, reusing the same authorization function
  // used everywhere else documents are read.
  if (type === "document_link") {
    const targetId = (JSON.parse(geom.json!) as { target_document_id: number }).target_document_id;
    const targetDoc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [targetId]);
    if (!targetDoc) {
      res.status(400).json({ error: "target_document_not_found" }); return;
    }
    if (!(await canRead(req.tenantDb!, userRoleIds, targetDoc, userId))) {
      res.status(403).json({ error: "forbidden" }); return;
    }
  }

  // Anchor point: comments, sticky notes, and stamps use the client x/y;
  // geometry types fall back to the geometry-derived anchor so the legacy
  // x/y CHECKs stay honest.
  const xRaw = x === undefined || x === null ? (isVideo ? 0.5 : geom.anchor?.x ?? NaN) : Number(x);
  const yRaw = y === undefined || y === null ? (isVideo ? 0.5 : geom.anchor?.y ?? NaN) : Number(y);
  const xN = xRaw;
  const yN = yRaw;
  const txt = typeof comment === "string" ? comment.trim() : "";
  if (!Number.isInteger(pageN) || pageN < 1) { res.status(400).json({ error: "page must be integer >= 1" }); return; }
  if (!Number.isFinite(xN) || xN < 0 || xN > 1) { res.status(400).json({ error: "x must be 0..1" }); return; }
  if (!Number.isFinite(yN) || yN < 0 || yN > 1) { res.status(400).json({ error: "y must be 0..1" }); return; }
  // Comment text is mandatory for comment + sticky (the note body) and anchor
  // (a bookmark needs a label to be useful); optional context for every other
  // type (column is NOT NULL, so empty string is stored).
  if ((type === "comment" || type === "sticky" || type === "anchor") && !txt) {
    res.status(400).json({ error: "comment is required" }); return;
  }
  if (txt.length > 1000) { res.status(400).json({ error: "comment must be <= 1000 chars" }); return; }

  // Step 17: video time-coded annotations.
  let tsStart: number | null = null;
  let tsEnd: number | null = null;
  if (timestamp_seconds !== undefined && timestamp_seconds !== null) {
    tsStart = Number(timestamp_seconds);
    if (!Number.isFinite(tsStart) || tsStart < 0) {
      res.status(400).json({ error: "timestamp_seconds must be >= 0" }); return;
    }
  }
  if (time_range_end_seconds !== undefined && time_range_end_seconds !== null) {
    tsEnd = Number(time_range_end_seconds);
    if (!Number.isFinite(tsEnd) || tsEnd < 0) {
      res.status(400).json({ error: "time_range_end_seconds must be >= 0" }); return;
    }
    if (tsStart === null || tsEnd <= tsStart) {
      res.status(400).json({ error: "time_range_end_seconds must be > timestamp_seconds" }); return;
    }
  }
  if (isVideo && tsStart === null) {
    res.status(400).json({ error: "timestamp_seconds is required for video annotations" }); return;
  }
  if (!isVideo && (tsStart !== null || tsEnd !== null)) {
    res.status(400).json({ error: "timestamp_seconds is only valid on video assets" }); return;
  }

  const ins = await req.tenantDb!.run(
    `INSERT INTO annotations (asset_id, page, x, y, comment, author_id, timestamp_seconds, time_range_end_seconds, annotation_type, geometry_json, color)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [asset.id, pageN, xN, yN, txt, userId, tsStart, tsEnd, type, geom.json, colorN],
  );
  const row = await req.tenantDb!.get<AnnotationRow>(
    "SELECT * FROM annotations WHERE id = ?", [Number(ins.lastInsertRowid)],
  );
  auditOnDocument(req, doc, "annotation.create", {
    module: "annotations",
    targetType: "annotation",
    targetId: Number(ins.lastInsertRowid),
    after: {
      document_number: doc.document_number,
      annotation_id: Number(ins.lastInsertRowid),
      annotation_type: type,
      comment: txt.slice(0, 200),
    },
    fieldChanges: [{ field: "annotation", old: null, new: type }],
    reason: txt.slice(0, 200) || type,
  });
  res.status(201).json(row);
});

router.get("/assets/:id/annotations", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const rows = await req.tenantDb!.all<AnnotationRow & {
    author_name: string | null;
    resolver_name: string | null;
    resolved_in_version_label: string | null;
  }>(
    `SELECT an.*,
            (SELECT name FROM users WHERE id = an.author_id) AS author_name,
            (SELECT name FROM users WHERE id = an.resolved_by_id) AS resolver_name,
            (SELECT version_major || '.' || version_minor FROM assets WHERE id = an.resolved_in_version) AS resolved_in_version_label
       FROM annotations an
      WHERE an.asset_id = ?
      ORDER BY
        CASE WHEN an.timestamp_seconds IS NULL THEN 1 ELSE 0 END,
        an.timestamp_seconds ASC,
        an.page ASC,
        an.created_at ASC`,
    [asset.id],
  );
  // Attach reply threads (annotations v2).
  interface ReplyOut {
    id: number; annotation_id: number; author_id: number; body: string;
    created_at: string; author_name: string | null;
  }
  const ids = rows.map((r) => r.id);
  const repliesByAnno = new Map<number, ReplyOut[]>();
  if (ids.length > 0) {
    const placeholders = ids.map(() => "?").join(",");
    const replyRows = await req.tenantDb!.all<ReplyOut>(
      `SELECT r.id, r.annotation_id, r.author_id, r.body, r.created_at,
              (SELECT name FROM users WHERE id = r.author_id) AS author_name
         FROM annotation_replies r
        WHERE r.annotation_id IN (${placeholders})
        ORDER BY r.created_at ASC, r.id ASC`,
      ids,
    );
    for (const r of replyRows) {
      const list = repliesByAnno.get(r.annotation_id) ?? [];
      list.push(r);
      repliesByAnno.set(r.annotation_id, list);
    }
  }
  res.json(rows.map((r) => {
    const replies = repliesByAnno.get(r.id) ?? [];
    return { ...r, replies, reply_count: replies.length };
  }));
});

// Always-quoted (this export's historic format) + formula-neutralised.
function csvEscape(v: string | number | null | undefined): string {
  return csvCell(v, { alwaysQuote: true });
}

// ---------------------------------------------------------------------------
// GET /assets/:id/annotations/export — CSV of every annotation across the
// WHOLE asset family (all versions, not just the one passed in :id). Read
// gated the same as the JSON annotations list. Annotations are never carried
// forward between versions (see handleNewVersion), so this is the only way
// to get an offline record of review markup spanning a document's asset
// history — there is no PDF/flattened export, only this tabular one.
// ---------------------------------------------------------------------------
router.get("/assets/:id/annotations/export", async (req: Request, res: Response) => {
  const asset = await loadAssetOrFail(req, res); if (!asset) return;
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const root = asset.root_asset_id ?? asset.id;
  const rows = await req.tenantDb!.all<AnnotationRow & {
    author_name: string | null;
    resolver_name: string | null;
    resolved_in_version_label: string | null;
    version_major: number;
    version_minor: number;
    file_name: string;
  }>(
    `SELECT an.*,
            (SELECT name FROM users WHERE id = an.author_id) AS author_name,
            (SELECT name FROM users WHERE id = an.resolved_by_id) AS resolver_name,
            (SELECT version_major || '.' || version_minor FROM assets WHERE id = an.resolved_in_version) AS resolved_in_version_label,
            a.version_major, a.version_minor, a.file_name
       FROM annotations an
       JOIN assets a ON a.id = an.asset_id
      WHERE a.root_asset_id = ?
      ORDER BY a.asset_version ASC,
        CASE WHEN an.timestamp_seconds IS NULL THEN 1 ELSE 0 END,
        an.timestamp_seconds ASC, an.page ASC, an.created_at ASC`,
    [root],
  );

  const lines: string[] = [
    "Version,File,Page,Timestamp (s),Type,Status,Comment,Author,Created At,Resolved By,Resolved At,Resolved In Version",
  ];
  for (const r of rows) {
    lines.push([
      `${r.version_major}.${r.version_minor}`,
      r.file_name,
      r.timestamp_seconds == null ? r.page : "",
      r.timestamp_seconds ?? "",
      r.annotation_type,
      r.status,
      r.comment,
      r.author_name ?? "",
      r.created_at,
      r.resolver_name ?? "",
      r.resolved_at ?? "",
      r.resolved_in_version_label ?? "",
    ].map(csvEscape).join(","));
  }

  const csv = lines.join("\n");
  // file_name is user-supplied at upload time -- strip anything that could
  // break out of the quoted Content-Disposition value or inject headers.
  const safeAssetName = asset.file_name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${doc.document_number}-${safeAssetName}-annotations.csv"`,
  );
  res.send(csv);
});

router.patch("/annotations/:id", async (req: Request, res: Response) => {
  const an = await loadAnnotationOrFail(req, res); if (!an) return;
  const asset = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [an.asset_id]);
  if (!asset) { res.status(404).json({ error: "asset_missing" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const body = req.body ?? {};
  const wantsCommentUpdate = typeof body.comment === "string";
  const wantsStatusUpdate = typeof body.status === "string";

  // Annotations v2 (V1.2): note text is review discussion — authors may edit
  // it even on locked assets / approved docs. Status changes still mutate the
  // mark's review state, so those stay gated by lock.
  const locked = asset.is_locked === 1 || (await isDocumentLocked(req.tenantDb!, doc));
  if (wantsStatusUpdate && locked) {
    if (asset.is_locked === 1) {
      res.status(409).json({ error: "Asset is locked; annotations are read-only" }); return;
    }
    res.status(403).json({ error: "document_locked" }); return;
  }

  if (wantsCommentUpdate) {
    if (an.author_id !== userId) {
      res.status(403).json({ error: "only_author_can_edit_comment" }); return;
    }
    const txt = body.comment.trim();
    // comment/sticky pins need text; mark types may clear optional notes.
    const requiresText =
      an.annotation_type === "comment" ||
      an.annotation_type === "pin" ||
      an.annotation_type === "sticky" ||
      an.annotation_type === "anchor";
    if (requiresText && !txt) { res.status(400).json({ error: "comment is required" }); return; }
    if (txt.length > 1000) { res.status(400).json({ error: "comment must be <= 1000 chars" }); return; }
    await req.tenantDb!.run(
      "UPDATE annotations SET comment = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [txt, an.id],
    );
  }

  if (wantsStatusUpdate) {
    if (!(await canAnnotate(req, doc, userId))) {
      res.status(403).json({ error: "no_annotation_write_permission" }); return;
    }
    const s = body.status;
    if (s !== "open" && s !== "resolved" && s !== "wont_fix") {
      res.status(400).json({ error: "invalid status" }); return;
    }
    if (s === "open") {
      await req.tenantDb!.run(
        "UPDATE annotations SET status = 'open', resolved_by_id = NULL, resolved_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [an.id],
      );
    } else {
      await req.tenantDb!.run(
        "UPDATE annotations SET status = ?, resolved_by_id = ?, resolved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [s, userId, an.id],
      );
    }
  }

  const row = await req.tenantDb!.get<AnnotationRow>("SELECT * FROM annotations WHERE id = ?", [an.id]);
  auditOnDocument(req, doc, "annotation.update", {
    module: "annotations",
    targetType: "annotation",
    targetId: an.id,
    before: { status: an.status, comment: an.comment },
    after: {
      document_number: doc.document_number,
      status: row?.status ?? body.status,
      comment: wantsCommentUpdate ? body.comment : an.comment,
    },
    reason: wantsStatusUpdate ? `status ${an.status} → ${body.status}` : "comment edited",
  });
  res.json(row);
});

router.delete("/annotations/:id", async (req: Request, res: Response) => {
  const an = await loadAnnotationOrFail(req, res); if (!an) return;
  const asset = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [an.asset_id]);
  if (!asset) { res.status(404).json({ error: "asset_missing" }); return; }
  if (asset.is_locked === 1) {
    res.status(409).json({ error: "Asset is locked; annotations are read-only" }); return;
  }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  // F1 — read gate first: author/stage-owner status alone is not enough if the
  // user can no longer read the document (e.g. external designer un-assigned).
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  const isStageOwner = !!stage && stage.owner_role_id != null && userRoleIds.includes(stage.owner_role_id);
  if (an.author_id !== userId && !isStageOwner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  await req.tenantDb!.run("DELETE FROM annotations WHERE id = ?", [an.id]);
  auditOnDocument(req, doc, "annotation.delete", {
    module: "annotations",
    targetType: "annotation",
    targetId: an.id,
    before: { annotation_id: an.id, comment: an.comment, document_number: doc.document_number },
    fieldChanges: [{ field: "annotation", old: an.comment?.slice(0, 80) ?? an.id, new: null }],
  });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// POST /annotations/:id/resolve  (Step 23 — version-aware resolve)
// Body: { resolved_in_asset_id: number }
//
// Resolves an annotation AND records WHICH later version supplied the fix.
// Used exclusively from the side-by-side AssetCompareModal — the per-version
// AssetPreviewModal continues to use PATCH /annotations/:id with
// {status:"resolved"} (which leaves resolved_in_version NULL).
//
// Validations:
//   1. annotation must currently be 'open' (idempotency — re-resolving a
//      resolved annotation is a 409, not silent overwrite, so the rail
//      can't accidentally repoint a previous fix at a different version).
//   2. resolved_in_asset_id must exist, belong to the same root_asset_id
//      family as the annotation's asset.
//   3. resolved_in_asset_id's asset_version must be STRICTLY GREATER than
//      the annotated asset's version — you cannot "resolve in v1" an issue
//      raised on v2.
//   4. canAnnotate(req, doc, userId) — same gate as PATCH/DELETE; reuses
//      Step 12A's per-stage add_comment grant or canEdit on the current
//      stage. Locked assets are rejected upstream (asset.is_locked check).
// ---------------------------------------------------------------------------
router.post("/annotations/:id/resolve", async (req: Request, res: Response) => {
  const an = await loadAnnotationOrFail(req, res); if (!an) return;
  const asset = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [an.asset_id]);
  if (!asset) { res.status(404).json({ error: "asset_missing" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  // Step 18c — doc lock supersedes asset-level lock for consistent error code.
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  if (asset.is_locked === 1) {
    res.status(409).json({ error: "Asset is locked; annotations are read-only" }); return;
  }

  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  if (!(await canAnnotate(req, doc, userId))) {
    res.status(403).json({ error: "no_annotation_write_permission" }); return;
  }

  if (an.status !== "open") {
    res.status(409).json({ error: "annotation_not_open", current_status: an.status }); return;
  }

  const targetId = Number((req.body ?? {}).resolved_in_asset_id);
  if (!Number.isFinite(targetId)) {
    res.status(400).json({ error: "resolved_in_asset_id is required" }); return;
  }
  const target = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [targetId]);
  if (!target) { res.status(400).json({ error: "resolve_target_not_found" }); return; }

  // Family check: both rows must share a root_asset_id. Tolerate the legacy
  // case where root_asset_id is NULL on either side by falling back to own id
  // (Step 18 backfill UPDATEd every existing row but defensive doesn't hurt).
  const annRoot = asset.root_asset_id ?? asset.id;
  const tgtRoot = target.root_asset_id ?? target.id;
  if (annRoot !== tgtRoot) {
    res.status(400).json({ error: "resolve_target_wrong_family" }); return;
  }
  if (target.asset_version <= asset.asset_version) {
    res.status(400).json({
      error: "resolve_target_must_be_later_version",
      annotation_version: asset.asset_version,
      target_version: target.asset_version,
    });
    return;
  }

  // Atomic conditional update — guards against the lost-update race where
  // two concurrent /resolve requests both pass the `an.status === 'open'`
  // check above and race the write. The second writer sees `changes === 0`
  // and returns 409, matching the idempotency semantic of the pre-check.
  // (Same pattern Step 22b uses for password change.)
  const result = await req.tenantDb!.run(
    `UPDATE annotations
        SET status = 'resolved',
            resolved_by_id = ?,
            resolved_at = CURRENT_TIMESTAMP,
            resolved_in_version = ?,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'open'`,
    [userId, target.id, an.id],
  );
  if (result.changes === 0) {
    res.status(409).json({ error: "annotation_not_open", current_status: "resolved" });
    return;
  }

  const row = await req.tenantDb!.get(
    `SELECT an.*,
            (SELECT name FROM users WHERE id = an.author_id) AS author_name,
            (SELECT name FROM users WHERE id = an.resolved_by_id) AS resolver_name,
            (SELECT version_major || '.' || version_minor FROM assets WHERE id = an.resolved_in_version) AS resolved_in_version_label
       FROM annotations an
      WHERE an.id = ?`,
    [an.id],
  );
  auditOnDocument(req, doc, "annotation.resolve", {
    module: "annotations",
    targetType: "annotation",
    targetId: an.id,
    before: { status: an.status },
    after: { status: "resolved", resolved_in_asset_id: target.id, document_number: doc.document_number },
    reason: "annotation resolved",
  });
  res.json(row);
});

// ---------------------------------------------------------------------------
// Annotations v2 — reply threads.
// Any user who can read the document may reply, including on locked assets /
// approved docs. Lock only gates creating/moving the marks themselves.
// ---------------------------------------------------------------------------
router.post("/annotations/:id/replies", async (req: Request, res: Response) => {
  const an = await loadAnnotationOrFail(req, res); if (!an) return;
  const asset = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [an.asset_id]);
  if (!asset) { res.status(404).json({ error: "asset_missing" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const body = typeof (req.body ?? {}).body === "string" ? (req.body.body as string).trim() : "";
  if (!body) { res.status(400).json({ error: "body is required" }); return; }
  if (body.length > 1000) { res.status(400).json({ error: "body must be <= 1000 chars" }); return; }

  const ins = await req.tenantDb!.run(
    "INSERT INTO annotation_replies (annotation_id, author_id, body) VALUES (?, ?, ?)",
    [an.id, userId, body],
  );
  const row = await req.tenantDb!.get(
    `SELECT r.id, r.annotation_id, r.author_id, r.body, r.created_at,
            (SELECT name FROM users WHERE id = r.author_id) AS author_name
       FROM annotation_replies r WHERE r.id = ?`,
    [ins.lastInsertRowid],
  );
  auditOnDocument(req, doc, "annotation.reply", {
    module: "annotations",
    targetType: "annotation",
    targetId: an.id,
    after: { annotation_id: an.id, reply_id: Number(ins.lastInsertRowid), body: body.slice(0, 200), document_number: doc.document_number },
    fieldChanges: [{ field: "reply", old: null, new: body.slice(0, 80) }],
  });
  res.status(201).json(row);
});

router.delete("/annotation-replies/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const reply = await req.tenantDb!.get<{ id: number; annotation_id: number; author_id: number }>(
    "SELECT id, annotation_id, author_id FROM annotation_replies WHERE id = ?", [id],
  );
  if (!reply) { res.status(404).json({ error: "not_found" }); return; }
  const an = await req.tenantDb!.get<AnnotationRow>("SELECT * FROM annotations WHERE id = ?", [reply.annotation_id]);
  if (!an) { res.status(404).json({ error: "not_found" }); return; }
  const asset = await req.tenantDb!.get<AssetRow>("SELECT * FROM assets WHERE id = ?", [an.asset_id]);
  if (!asset) { res.status(404).json({ error: "asset_missing" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [asset.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  const isStageOwner = !!stage && stage.owner_role_id != null && userRoleIds.includes(stage.owner_role_id);
  if (reply.author_id !== userId && !isStageOwner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  await req.tenantDb!.run("DELETE FROM annotation_replies WHERE id = ?", [reply.id]);
  auditOnDocument(req, doc, "annotation.reply_delete", {
    module: "annotations",
    targetType: "annotation",
    targetId: an.id,
    before: { reply_id: reply.id, annotation_id: an.id, document_number: doc.document_number },
  });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// DELETE /claim-anchors/:id — remove a claim placemark.
// Same rules as annotation delete: document lock forbids, author or
// stage-owner only. The document↔claim link is NOT removed here.
// ---------------------------------------------------------------------------
router.delete("/claim-anchors/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const anchor = await req.tenantDb!.get<{ id: number; document_id: number; created_by: number }>(
    "SELECT id, document_id, created_by FROM claim_anchors WHERE id = ?", [id],
  );
  if (!anchor) { res.status(404).json({ error: "not_found" }); return; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [anchor.document_id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  if (await isDocumentLocked(req.tenantDb!, doc)) {
    res.status(403).json({ error: "document_locked" }); return;
  }
  const userId = req.session.userId!;
  const { effectiveRoleIds: userRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const stage = await req.tenantDb!.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  const isStageOwner = !!stage && stage.owner_role_id != null && userRoleIds.includes(stage.owner_role_id);
  const isCreatorOrEditor =
    anchor.created_by === userId ||
    doc.created_by === userId ||
    (stage != null && (await canEdit(req.tenantDb!, userRoleIds, stage)));
  if (!isCreatorOrEditor && !isStageOwner) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  await req.tenantDb!.run("DELETE FROM claim_anchors WHERE id = ?", [id]);
  auditOnDocument(req, doc, "document.claim_anchor_remove", {
    targetType: "claim_anchor",
    targetId: id,
    before: { anchor_id: id, document_number: doc.document_number },
    fieldChanges: [{ field: "claim_anchor", old: id, new: null }],
  });
  res.status(204).end();
});

export default router;
