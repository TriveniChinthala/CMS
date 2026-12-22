/**
 * Modular Content assembly — Roadmap #97.
 *
 * Mounted UNMOUNTED-PREFIX in routes/index.ts (i.e. `router.use(
 * documentModulesRouter)`), so it claims /documents/:id/modules before
 * routes/documents.ts's own /:id patterns would swallow it — the same
 * hand-sequenced arrangement assetsRouter, designInstancesRouter and
 * documentsMlrRouter already participate in, and the reason each of those
 * carries the same note.
 *
 * AUTHORIZATION. Composing a document is EDITING it, so writes go through the
 * EXISTING `canModifyDocumentClaims` — the gate POST/DELETE
 * /documents/:id/claims already uses — rather than a new one. Linking a module
 * to a document is the same shape of act as linking a claim: creator always
 * allowed, otherwise canEdit on the current stage, and isDocumentLocked always
 * denies. That last part is where this feature inherits the approval lock for
 * free: an approved document's composition cannot be rewritten underneath it
 * without going through a minor amendment, exactly like its data_json and its
 * claim links.
 *
 * The MODULES themselves are administered at /api/admin/text-assets — this
 * router does not create, approve or withdraw anything. See
 * services/modularContent.ts.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import {
  canModifyDocumentClaims,
  canRead,
  getUserRoleIds,
  type DocumentRow,
} from "../services/document.js";
import {
  ModularContentError,
  assembleDocument,
  listDocumentModules,
  listDocumentsAffectedByModule,
  listDriftedModules,
  moveModule,
  removeModuleAt,
} from "../services/modularContent.js";
import { validateAssembly } from "../services/modularContentValidator.js";
import { TextAssetConflictError, TextAssetValidationError } from "../services/textAssets.js";
import { renderDocumentEmail } from "../services/emailBuilder.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Map every error this router can produce onto a status.
 *
 * Includes the TEXT-ASSET errors, unmapped, on purpose: assembling a withdrawn
 * module fails inside recordTextAssetUsage, and the caller should get the same
 * 409 they get for pasting one from the library screen rather than a different
 * code for the same refusal.
 */
function sendError(res: Response, e: unknown): boolean {
  if (e instanceof ModularContentError) {
    const status =
      e.code === "document_not_found" || e.code === "module_not_found" ? 404
        : e.code === "too_many_modules" ? 409
          : 400;
    res.status(status).json({ error: e.code, message: e.message });
    return true;
  }
  if (e instanceof TextAssetConflictError) {
    res.status(409).json({ error: "module_not_usable", message: e.message });
    return true;
  }
  if (e instanceof TextAssetValidationError) {
    const notFound = /not found\.$/.test(e.message);
    res.status(notFound ? 404 : 400).json({ error: "invalid_module", message: e.message });
    return true;
  }
  return false;
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (!sendError(res, e)) throw e;
  }
}

/** Load the document and enforce read (and optionally edit) access. */
async function gate(
  req: Request,
  res: Response,
  documentId: number,
  mode: "read" | "write",
): Promise<DocumentRow | null> {
  const tdb = req.tenantDb!;
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return null; }

  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, req.session.userId!);
  if (!(await canRead(tdb, effectiveRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  if (mode === "write") {
    const roleIds = await getUserRoleIds(tdb, req.session.userId!);
    // canModifyDocumentClaims, unchanged, rather than a hand-rolled
    // canEdit + isDocumentLocked pair. It is the EXISTING gate for
    // POST/DELETE /documents/:id/claims, and composing a document from modules
    // is the same shape of act as linking claims to it: creator always allowed,
    // otherwise canEdit on the current stage, and the document lock always
    // denies. Reusing it means the approval lock and the minor-amendment window
    // behave identically for modules and for claims without a second
    // implementation to keep in step.
    if (!(await canModifyDocumentClaims(tdb, doc, req.session.userId!, roleIds))) {
      res.status(403).json({ error: "document_not_editable" });
      return null;
    }
  }
  return doc;
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "content",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

router.get("/documents/:id/modules", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await gate(req, res, documentId, "read"))) return;
  res.json({
    modules: await listDocumentModules(req.tenantDb!, documentId),
    // Returned with the composition, not behind a second request. The builder
    // shows errors and warnings against the list it is displaying, so fetching
    // them separately would leave a window in which the two disagree.
    validation: await validateAssembly(req.tenantDb!, documentId),
  });
});

/**
 * Assembly validation on its own — the same answer the composition reads
 * carry, for a caller that already has the module list and only wants the
 * verdict (the document header's status chip, a pre-transition check).
 *
 * Read-only, so it takes the READ gate: being able to see a document is being
 * able to see whether its composition is sound.
 */
router.get("/documents/:id/modules/validate", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await gate(req, res, documentId, "read"))) return;
  res.json(await validateAssembly(req.tenantDb!, documentId));
});

/**
 * The CRM Email Builder's live preview (Roadmap #96).
 *
 * Lives on this router rather than its own because it is a RENDER of the
 * composition these routes already own — same document, same canRead gate, same
 * ordered list. It stores nothing: an email IS its module list, which is why
 * services/emailBuilder.ts adds no table.
 *
 * A preview includes drifted modules by default. An author must be able to see
 * what is actually in the document, including the block that stopped being
 * approved this morning — hiding it would show them an email that does not
 * exist. `driftedModules` in the response is what the UI warns on.
 */
router.get("/documents/:id/email-preview", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await gate(req, res, documentId, "read"))) return;
  const widthRaw = Number(req.query.width);
  res.json(await renderDocumentEmail(req.tenantDb!, documentId, {
    subject: typeof req.query.subject === "string" ? req.query.subject : undefined,
    width: Number.isFinite(widthRaw) ? widthRaw : undefined,
  }));
});

/** "Which documents currently carry this module?" — the withdrawal view. */
router.get("/modules/:moduleId/documents", async (req: Request, res: Response) => {
  const moduleId = parseId(req.params.moduleId);
  if (moduleId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ documents: await listDocumentsAffectedByModule(req.tenantDb!, moduleId) });
});

/** Every assembled module that is no longer approved — the compliance sweep. */
router.get("/modules/drift", async (req: Request, res: Response) => {
  res.json({ drifted: await listDriftedModules(req.tenantDb!) });
});

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

router.put("/documents/:id/modules", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await gate(req, res, documentId, "write"))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const moduleIds = Array.isArray(body.module_ids) ? body.module_ids.map(Number) : null;
  if (moduleIds === null) {
    res.status(400).json({ error: "invalid_module_list", message: "module_ids must be an array." });
    return;
  }
  await handle(res, async () => {
    const before = await listDocumentModules(req.tenantDb!, documentId);
    const modules = await assembleDocument(
      rawDb, req.tenantId!, documentId, req.session.userId!, { moduleIds },
    );
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "document_modules_assembled",
      entityType: "document",
      entityId: documentId,
      before: { module_ids: before.map((m) => m.text_asset_id) },
      after: { module_ids: modules.map((m) => m.text_asset_id) },
    });
    // Validation is composed HERE rather than returned by assembleDocument,
    // which would have made services/modularContent.ts and its validator import
    // each other. See the validator's header — the route already knows about
    // both halves, so this is the layer where they meet.
    res.json({ modules, validation: await validateAssembly(req.tenantDb!, documentId) });
  });
});

router.delete("/documents/:id/modules/:position", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  const position = Number(req.params.position);
  if (documentId === null || !Number.isInteger(position) || position < 0) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  if (!(await gate(req, res, documentId, "write"))) return;
  await handle(res, async () => {
    const modules = await removeModuleAt(
      rawDb, req.tenantId!, documentId, req.session.userId!, position,
    );
    res.json({ modules, validation: await validateAssembly(req.tenantDb!, documentId) });
  });
});

router.post("/documents/:id/modules/move", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await gate(req, res, documentId, "write"))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  await handle(res, async () => {
    const modules = await moveModule(
      rawDb, req.tenantId!, documentId, req.session.userId!,
      Number(body.from), Number(body.to),
    );
    res.json({ modules, validation: await validateAssembly(req.tenantDb!, documentId) });
  });
});

export default router;
