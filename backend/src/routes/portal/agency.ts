/**
 * /api/portal/agency — the ONLY API surface an external agency user may reach.
 *
 * Follows the precedent of routes/dam/portal.ts: a separate, pre-filtered,
 * non-admin router rather than permission checks bolted onto the internal
 * document and asset routes.
 *
 * EVERY route below:
 *   1. runs requireUser (a real, active tenant session), then
 *   2. runs requireAgencyContext, which re-reads the agency identity FROM THE
 *      DATABASE — role + link + active agency — on every single request, and
 *   3. for document-scoped routes, calls assertDocumentAssigned, which proves
 *      a live agency_assignments row exists for THIS agency and THIS document.
 *
 * No agency id is ever accepted from the client. There is no route here that
 * takes an agency id at all: the agency is always derived from the session
 * user. That is what makes cross-agency access structurally impossible rather
 * than merely checked for.
 */

import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db as rawDb, withTransaction } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import {
  ALLOWED_EXTENSIONS, EXTENSION_TO_MIME, extFromName, isExtensionAllowed,
  expectedDetectedExts, tierForExt, relativeAssetPath,
} from "../../services/assetStorage.js";
import {
  uploadToTempWithTenantLimit as agencyUploadLimit,
  detectFileExt,
  writeUploadedFile,
} from "../../services/uploadedFile.js";
import { recordUploadForScan } from "../../services/malwareScan.js";
import { getStorageDriver } from "../../services/storageConfig.js";
import { requireUser } from "../../middleware/auth.js";
import { writeAudit } from "../../services/audit.js";
import { logActivity } from "../../services/analytics/activity-logger.js";
import {
  sendNotification, usersInRole, dedupeRecipientIds, buildDocumentUrl,
} from "../../services/notifications.js";
import {
  resolveAgencyContext,
  listMyAssignments,
  getPortalDocument,
  listPortalAnnotations,
  listPortalComments,
  addPortalComment,
  submitAssignment,
  assertDocumentAssigned,
  listAgencyPerformance,
  AgencyError,
} from "../../services/agency/agency-service.js";

const router: IRouter = Router();
router.use(requireUser);

/**
 * Re-resolves the caller's agency from the database on every request. A
 * non-agency user (including a tenant admin) gets a 403 here: this surface
 * exists only for agency users, and letting an admin browse it would create a
 * second, differently-shaped access path to the same data.
 */
async function requireAgencyContext(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    req.agency = await resolveAgencyContext(req.tenantDb!, req.session.userId!);
    next();
  } catch (e) {
    if (e instanceof AgencyError) {
      res.status(403).json({ error: e.code });
      return;
    }
    next(e);
  }
}
router.use(requireAgencyContext);

/** Map an AgencyError onto the right status, consistently across the router. */
function sendAgencyError(res: Response, e: unknown): boolean {
  if (!(e instanceof AgencyError)) return false;
  // `not_found` for a document this agency is not assigned — deliberately not
  // 403. See assertDocumentAssigned's docstring.
  const status = e.code === "not_found" ? 404 : 400;
  res.status(status).json({ error: e.code });
  return true;
}

function documentIdParam(req: Request, res: Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return null;
  }
  return id;
}

// ---------------------------------------------------------------------------
// GET /api/portal/agency/me — who this agency user is
// ---------------------------------------------------------------------------
router.get("/me", (req: Request, res: Response) => {
  const ctx = req.agency!;
  res.json({
    agency_id: ctx.agencyId,
    agency_name: ctx.agencyName,
    agency_code: ctx.agencyCode,
    agency_role: ctx.agencyRole,
  });
});

// ---------------------------------------------------------------------------
// GET /api/portal/agency/my-assignments
// ---------------------------------------------------------------------------
router.get("/my-assignments", async (req: Request, res: Response) => {
  res.json({ assignments: await listMyAssignments(req.tenantDb!, req.agency!) });
});

// ---------------------------------------------------------------------------
// GET /api/portal/agency/documents/:id — the restricted document view
// ---------------------------------------------------------------------------
router.get("/documents/:id", async (req: Request, res: Response) => {
  const id = documentIdParam(req, res);
  if (id == null) return;
  try {
    res.json(await getPortalDocument(req.tenantDb!, req.agency!, id));
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

// ---------------------------------------------------------------------------
// GET /api/portal/agency/documents/:id/annotations — READ ONLY
// ---------------------------------------------------------------------------
router.get("/documents/:id/annotations", async (req: Request, res: Response) => {
  const id = documentIdParam(req, res);
  if (id == null) return;
  try {
    res.json({ annotations: await listPortalAnnotations(req.tenantDb!, req.agency!, id) });
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

// ---------------------------------------------------------------------------
// GET / POST /api/portal/agency/documents/:id/comments
// ---------------------------------------------------------------------------
router.get("/documents/:id/comments", async (req: Request, res: Response) => {
  const id = documentIdParam(req, res);
  if (id == null) return;
  try {
    res.json({ comments: await listPortalComments(req.tenantDb!, req.agency!, id) });
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

router.post("/documents/:id/comments", async (req: Request, res: Response) => {
  const id = documentIdParam(req, res);
  if (id == null) return;
  const body = (req.body ?? {}) as { body?: unknown };
  try {
    const created = await addPortalComment(
      req.tenantDb!, req.agency!, id, typeof body.body === "string" ? body.body : "",
    );
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "comment_added",
      actorUserId: req.session.userId!,
      documentId: id,
      eventData: { via: "agency_portal", agency_code: req.agency!.agencyCode },
    });
    res.status(201).json(created);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

// ---------------------------------------------------------------------------
// POST /api/portal/agency/documents/:id/submit
//
// Records the handover on the ASSIGNMENT and notifies the internal team. It
// deliberately performs NO workflow transition — see the header of
// services/agency/agency-service.ts for the full reasoning: an agency user has
// no stage authority by construction, and running the transition under an
// internal user's identity would forge an actor in the Part 11 trail.
// ---------------------------------------------------------------------------
router.post("/documents/:id/submit", async (req: Request, res: Response) => {
  const id = documentIdParam(req, res);
  if (id == null) return;
  try {
    const result = await submitAssignment(req.tenantDb!, req.agency!, id);

    void writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "agency.assignment_submitted",
      tenantId: req.tenantId,
      module: "agency_portal",
      entityType: "agency_assignments",
      entityId: String(result.assignment_id),
      entityLabel: `${req.agency!.agencyName} — document ${id}`,
      targetType: "document",
      targetId: id,
      after: { ...result, agency_code: req.agency!.agencyCode },
      reason: "agency submitted work for internal review",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);

    void notifyInternalOfSubmission(req, id, result.submission_count);
    res.json(result);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

/**
 * Notify the internal side that the agency has submitted. Reuses the existing
 * notification system (services/notifications.ts) rather than building a
 * second one — the recipients are the person who made the assignment plus the
 * holders of the document's current stage owner role.
 */
async function notifyInternalOfSubmission(
  req: Request, documentId: number, submissionCount: number,
): Promise<void> {
  try {
    const tdb = req.tenantDb!;
    const assignment = await assertDocumentAssigned(tdb, req.agency!, documentId);
    const doc = await tdb.get<{
      document_number: string; title: string; current_stage_id: number;
    }>("SELECT document_number, title, current_stage_id FROM documents WHERE id = ?", [documentId]);
    if (!doc) return;
    const stage = await tdb.get<{ name: string; owner_role_id: number | null }>(
      "SELECT name, owner_role_id FROM stages WHERE id = ?", [doc.current_stage_id],
    );

    const recipients: Array<number | null> = [assignment.assigned_by];
    if (stage?.owner_role_id != null) {
      for (const u of await usersInRole(tdb, stage.owner_role_id)) recipients.push(u.id);
    }
    const ids = dedupeRecipientIds(recipients).filter((uid) => uid !== req.session.userId);
    if (ids.length === 0) return;

    await sendNotification({
      tenant_id: req.tenantId!,
      // Reuses the existing stage-transition template: this is a "work has
      // arrived for you" message, which is exactly what that template says.
      // Adding a whole new template registry entry for one sentence would be
      // more surface than the message is worth.
      event_type: "stage_transition_forward",
      document_id: documentId,
      recipient_user_ids: ids,
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        current_stage: stage?.name ?? "",
        to_stage: stage?.name ?? "",
        actor_name: req.agency!.agencyName,
        comment: `Agency submission #${submissionCount} received from ${req.agency!.agencyName}.`,
        document_url: buildDocumentUrl(documentId),
      },
    });
  } catch (e) {
    req.log?.warn(
      { err: (e as Error).message, documentId },
      "agency-portal: submission notification failed",
    );
  }
}

// ---------------------------------------------------------------------------
// POST /api/portal/agency/documents/:id/assets — upload a deliverable
//
// Deliberately NOT a call into routes/assets.ts's handleUpload: that handler's
// gate is the INTERNAL one (canWrite on the current stage, assets_locked, the
// one-asset limit). Routing an external user through it would mean an agency's
// access depended on internal stage permissions it must never hold.
//
// Instead this mirrors that handler's SAFETY steps exactly — extension
// allowlist, magic-byte sniff, tenant upload-size limit, same storage driver,
// same compensating delete when the byte write fails — while taking its
// authorisation solely from the agency assignment.
// ---------------------------------------------------------------------------

async function handleAgencyUpload(req: Request, res: Response): Promise<void> {
  const documentId = documentIdParam(req, res);
  if (documentId == null) return;
  const ctx = req.agency!;

  let assignment;
  try {
    assignment = await assertDocumentAssigned(req.tenantDb!, ctx, documentId);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
    return;
  }
  // An approved or cancelled assignment is finished; uploading into it would
  // change content the internal team has already signed off.
  if (assignment.status === "approved") {
    res.status(403).json({ error: "assignment_closed" }); return;
  }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file_required" }); return; }

  const declaredExt = extFromName(file.originalname);
  if (!isExtensionAllowed(declaredExt)) {
    res.status(415).json({
      error: "unsupported_file_type",
      allowed: [...ALLOWED_EXTENSIONS].sort(),
    });
    return;
  }
  // Magic-byte sniff, same contract as the internal uploader: formats with a
  // reliable signature must match; Tier 3 formats with no signature are
  // accepted on extension alone.
  const expected = expectedDetectedExts(declaredExt);
  if (expected !== null) {
    const detected = await detectFileExt(file);
    if (!detected || !expected.has(detected)) {
      res.status(415).json({ error: "content_does_not_match_extension" });
      return;
    }
  }

  const mime = EXTENSION_TO_MIME[declaredExt] ?? "application/octet-stream";
  const tier = tierForExt(declaredExt);
  const driver = await getStorageDriver(req.tenantId!, req.tenantDb!);

  const doc = await req.tenantDb!.get<{
    id: number; document_number: string; title: string; current_version_id: number | null;
  }>("SELECT id, document_number, title, current_version_id FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const currentVersion = await req.tenantDb!.get<{ major_version: number; minor_version: number }>(
    "SELECT major_version, minor_version FROM document_versions WHERE id = ?",
    [doc.current_version_id],
  );

  let row: { id: number; file_path: string; file_name: string };
  try {
    row = await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      const ins = await tdb.run(
        `INSERT INTO assets
           (document_id, document_version_id, file_name, mime_type, file_path, file_size,
            asset_version, version_major, version_minor, uploaded_by, conversion_status, storage_provider)
         VALUES (?, ?, ?, ?, '', ?, 1, ?, ?, ?, ?, ?)`,
        [
          doc.id, doc.current_version_id, file.originalname, mime, file.size,
          currentVersion?.major_version ?? 0, currentVersion?.minor_version ?? 1,
          ctx.userId,
          tier === "tier2" ? "pending" : "not_applicable",
          driver.provider,
        ],
      );
      const assetId = Number(ins.lastInsertRowid);
      const relPath = relativeAssetPath(req.tenantId!, doc.id, assetId, declaredExt);
      await tdb.run(
        "UPDATE assets SET root_asset_id = ?, file_path = ? WHERE id = ?",
        [assetId, relPath, assetId],
      );
      return { id: assetId, file_path: relPath, file_name: file.originalname };
    });
  } catch (e) {
    req.log?.error({ err: (e as Error).message, documentId }, "agency-portal: asset row insert failed");
    res.status(500).json({ error: "upload_failed" });
    return;
  }

  try {
    await writeUploadedFile(driver, row.file_path, file);
  } catch (e) {
    // Compensate, exactly as the internal uploader does: a failed byte write
    // must not leave a phantom asset row behind.
    try { await req.tenantDb!.run("DELETE FROM assets WHERE id = ?", [row.id]); } catch { /* ignore */ }
    req.log?.error({ err: (e as Error).message, assetId: row.id }, "agency-portal: byte write failed; row rolled back");
    res.status(500).json({ error: "file_write_failed" });
    return;
  }
  await recordUploadForScan(rawDb, req.tenantId!, row.id, driver);

  // An upload means work is under way, so the assignment leaves 'assigned'.
  if (assignment.status === "assigned" || assignment.status === "revision_requested") {
    await req.tenantDb!.run(
      "UPDATE agency_assignments SET status = 'in_progress' WHERE id = ?", [assignment.id],
    );
  }

  void writeAudit(rawDb, {
    actorId: ctx.userId,
    actorType: "user",
    action: "agency.asset_upload",
    tenantId: req.tenantId,
    module: "agency_portal",
    entityType: "asset",
    entityId: String(row.id),
    entityLabel: `${doc.document_number} — ${row.file_name}`,
    targetType: "document",
    targetId: doc.id,
    after: {
      agency_code: ctx.agencyCode, asset_id: row.id,
      file_name: row.file_name, mime_type: mime, file_size: file.size,
    },
    fieldChanges: [{ field: "file", old: null, new: row.file_name }],
    reason: "agency uploaded a deliverable",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  void logActivity(rawDb, {
    tenantId: req.tenantId!,
    eventType: "asset_uploaded",
    actorUserId: ctx.userId,
    documentId: doc.id,
    eventData: { via: "agency_portal", agency_code: ctx.agencyCode, file_name: row.file_name },
  });

  res.status(201).json({ asset_id: row.id, file_name: row.file_name, mime_type: mime, file_size: file.size });
}

router.post(
  "/documents/:id/assets",
  agencyUploadLimit,
  (req, res, next) => { handleAgencyUpload(req, res).catch(next); },
);

// ---------------------------------------------------------------------------
// GET /api/portal/agency/my-performance
//
// This agency's OWN metrics only — the agency id comes from the session
// context, never from the request, so there is no shape of this call that can
// return another agency's numbers.
// ---------------------------------------------------------------------------
router.get("/my-performance", async (req: Request, res: Response) => {
  res.json({ periods: await listAgencyPerformance(req.tenantDb!, req.agency!.agencyId) });
});

export default router;
