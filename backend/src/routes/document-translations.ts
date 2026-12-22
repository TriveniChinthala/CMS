// Translation Management endpoints. Mounted at root (like assets.ts /
// design-instances.ts) so it can claim /documents/:id/translations before
// documentsRouter's own /documents/:id catch-all would otherwise see it.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index";
import { requireUser } from "../middleware/auth";
import { writeAudit } from "../services/audit";
import { logActivity } from "../services/analytics/activity-logger.js";
import { canonicalCountryCode, isKnownCountryCode } from "../lib/countryCodes.js";
import {
  canRead, canEdit, getUserRoleIds, isDocumentLocked, type DocumentRow, type StageRow,
} from "../services/document";
import {
  getDocumentTranslationsView, createTranslationLink, createTranslationDocument,
  updateTranslation, deleteTranslationLink, createAllPendingTranslationDocuments,
  TranslationLegalHoldError,
  listTranslationComments, addTranslationComment, getTranslation, getTranslationCompare,
  getTranslationCoverage, acknowledgeTranslationUpdate, TranslationAlreadyCreatedError,
} from "../services/translations";
import { AiUnavailableError } from "../services/aiClient";

const router: IRouter = Router();
router.use(requireUser);

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  return doc;
}

// Same rule as design-instances.ts's canWriteDesign: lock wins, creator can
// always edit their own draft, otherwise follows the current stage's
// transition permissions.
async function canWriteTranslations(req: Request, doc: DocumentRow, userId: number): Promise<boolean> {
  const tdb = req.tenantDb!;
  if (await isDocumentLocked(tdb, doc)) return false;
  if (doc.created_by === userId) return true;
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  const userRoleIds = await getUserRoleIds(tdb, userId);
  return canEdit(tdb, userRoleIds, stage);
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId!, actorType: "user" as const,
    ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, tenantId: req.tenantId,
  };
}

/** Translation target markets are stored and accepted as ISO 3166-1 alpha-3. */
function validTargetCountryCode(code: string): boolean {
  const normalized = code.toUpperCase();
  return normalized.length === 3 && isKnownCountryCode(normalized) && canonicalCountryCode(normalized) === normalized;
}

router.get("/documents/:id/translations", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  res.json(await getDocumentTranslationsView(req.tenantDb!, doc.id));
});

router.post("/documents/:id/translations", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }

  const body = req.body ?? {};
  const targetLanguageCode = typeof body.target_language_code === "string" ? body.target_language_code.trim() : "";
  const targetLanguageLabel = typeof body.target_language_label === "string" ? body.target_language_label.trim() : "";
  const targetCountryCode = typeof body.target_country_code === "string" ? body.target_country_code.trim() : "";
  if (!targetLanguageCode || !targetLanguageLabel || !validTargetCountryCode(targetCountryCode)) {
    res.status(400).json({ error: "invalid_request" }); return;
  }
  try {
    const row = await createTranslationLink(req.tenantDb!, doc.id, {
      targetLanguageCode, targetLanguageLabel, targetCountryCode,
      translatorName: body.translator_name ?? null, translatorEmail: body.translator_email ?? null,
    }, userId);
    await writeAudit(rawDb, { ...auditCtx(req), action: "translation.linked", targetType: "document_translations", targetId: row.id, after: row });
    res.status(201).json(row);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") { res.status(409).json({ error: "translation_already_exists_for_language" }); return; }
    throw e;
  }
});

// Alias of POST /translations, kept as its own route to match the spec's
// separate "+Add Language" affordance one-for-one — same underlying logic.
router.post("/documents/:id/translations/add-language", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }

  const body = req.body ?? {};
  const targetLanguageCode = typeof body.target_language_code === "string" ? body.target_language_code.trim() : "";
  const targetLanguageLabel = typeof body.target_language_label === "string" ? body.target_language_label.trim() : "";
  const targetCountryCode = typeof body.target_country_code === "string" ? body.target_country_code.trim() : "";
  if (!targetLanguageCode || !targetLanguageLabel || !validTargetCountryCode(targetCountryCode)) {
    res.status(400).json({ error: "invalid_request" }); return;
  }
  try {
    const row = await createTranslationLink(req.tenantDb!, doc.id, { targetLanguageCode, targetLanguageLabel, targetCountryCode }, userId);
    res.status(201).json(row);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") { res.status(409).json({ error: "translation_already_exists_for_language" }); return; }
    throw e;
  }
});

router.post("/documents/:id/translations/:translationId/create-document", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const translationId = Number(req.params.translationId);
  const translation = await getTranslation(req.tenantDb!, translationId);
  if (!translation || translation.source_document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }

  try {
    const result = await createTranslationDocument(rawDb, req.tenantDb!, req.tenantId!, translationId, userId);
    await writeAudit(rawDb, {
      ...auditCtx(req), action: "translation.document_created", targetType: "documents", targetId: result.documentId,
      after: { translationId, ...result },
    });
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "translation_created",
      actorUserId: userId,
      documentId: result.documentId,
      eventData: {
        source_document_id: doc.id,
        translation_id: translationId,
        language: translation.target_language_code,
        target_country: translation.target_country_code,
      },
    });
    res.status(201).json({ document_id: result.documentId, document_number: result.documentNumber, claims_mapping: result.claimsMapping, regulatory_differences: result.regulatoryDifferences });
  } catch (e) {
    if (e instanceof TranslationAlreadyCreatedError) { res.status(409).json({ error: "translation_already_has_document" }); return; }
    if (e instanceof AiUnavailableError) { res.status(503).json({ error: "ai_unavailable", detail: e.message }); return; }
    if (e instanceof Error && /parseable translation/.test(e.message)) { res.status(502).json({ error: "ai_response_invalid", detail: e.message }); return; }
    throw e;
  }
});

router.patch("/documents/:id/translations/:translationId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const translationId = Number(req.params.translationId);
  const existing = await getTranslation(req.tenantDb!, translationId);
  if (!existing || existing.source_document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }

  const body = req.body ?? {};
  const row = await updateTranslation(req.tenantDb!, translationId, {
    translationStatus: body.translation_status, translatorName: body.translator_name,
    translatorEmail: body.translator_email, reviewerName: body.reviewer_name,
  });
  await writeAudit(rawDb, { ...auditCtx(req), action: "translation.updated", targetType: "document_translations", targetId: translationId, before: existing, after: row });
  res.json(row);
});

router.delete("/documents/:id/translations/:translationId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const translationId = Number(req.params.translationId);
  const existing = await getTranslation(req.tenantDb!, translationId);
  if (!existing || existing.source_document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }

  try {
    // F18 — refused while either side is under legal hold; see the service.
    await deleteTranslationLink(req.tenantDb!, translationId, {
      db: rawDb, tenantId: req.tenantId!,
    });
  } catch (e) {
    if (e instanceof TranslationLegalHoldError) {
      res.status(423).json({ error: "legal_hold", message: e.message });
      return;
    }
    throw e;
  }
  await writeAudit(rawDb, { ...auditCtx(req), action: "translation.unlinked", targetType: "document_translations", targetId: translationId, before: existing });
  res.status(204).end();
});

router.post("/documents/:id/translations/create-all-pending", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const results = await createAllPendingTranslationDocuments(rawDb, req.tenantDb!, req.tenantId!, doc.id, userId);
  res.json({ results });
});

router.post("/documents/:id/translations/:translationId/acknowledge-update", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteTranslations(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const translationId = Number(req.params.translationId);
  const existing = await getTranslation(req.tenantDb!, translationId);
  if (!existing || (existing.source_document_id !== doc.id && existing.translated_document_id !== doc.id)) {
    res.status(404).json({ error: "not_found" }); return;
  }
  const row = await acknowledgeTranslationUpdate(req.tenantDb!, translationId);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  await writeAudit(rawDb, { ...auditCtx(req), action: "translation.update_acknowledged", targetType: "document_translations", targetId: translationId, before: existing, after: row });
  res.json(row);
});

router.get("/documents/:id/translations/:translationId/comments", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const translationId = Number(req.params.translationId);
  res.json(await listTranslationComments(req.tenantDb!, translationId));
});

router.post("/documents/:id/translations/:translationId/comments", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const translationId = Number(req.params.translationId);
  const commentText = typeof req.body?.comment_text === "string" ? req.body.comment_text.trim() : "";
  if (!commentText) { res.status(400).json({ error: "comment_text is required" }); return; }
  const row = await addTranslationComment(req.tenantDb!, translationId, userId, commentText, req.body?.comment_type ?? "general");
  res.status(201).json(row);
});

// Feature 5 — side-by-side compare. The document in the URL must BE a
// translation (have a source linked); returns 404 otherwise.
router.get("/documents/:id/translation-compare", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const compare = await getTranslationCompare(req.tenantDb!, doc.id);
  if (!compare) { res.status(404).json({ error: "not_a_translation" }); return; }
  res.json(compare);
});

// Feature 6 — coverage map. Tenant-wide analytics, gated on being a signed-in
// tenant member only (matches most of routes/insights.ts) — it does not
// apply the per-document visibility predicate documents.ts's list endpoint
// does, so treat it as a management-level summary, not a document viewer.
router.get("/analytics/translation-coverage", async (req: Request, res: Response) => {
  const therapyAreaId = req.query.therapy_id ? Number(req.query.therapy_id) : undefined;
  const documentTypeId = req.query.content_type ? Number(req.query.content_type) : undefined;
  const countryCodes = Array.isArray(req.query.country_codes)
    ? (req.query.country_codes as string[])
    : typeof req.query.country_codes === "string" ? [req.query.country_codes] : undefined;
  res.json(await getTranslationCoverage(req.tenantDb!, { therapyAreaId, documentTypeId, countryCodes }));
});

export default router;
