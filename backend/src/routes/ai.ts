// Phase 2 — AI content generation assistant. Session-authenticated (any
// tenant user), mounted at /api/ai. Mirrors the check_claim_compliance
// screening from the MCP tools (routes/mcp.ts is the API-key surface for
// external clients; this is the in-app surface for a logged-in user).
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db as rawDb } from "../db/pg/index";
import { generateContent } from "../services/aiContentGenerator";
import { isAiAvailable, AiUnavailableError } from "../services/aiClient";
import { scoreContent } from "../services/brandVoiceScoring";
import { localizeDocument } from "../services/aiLocalization";
import { repurposeContent } from "../services/aiRepurposing";
import { generateFromBrief } from "../services/briefGenerator";
import { logActivity } from "../services/analytics/activity-logger";
import { classifyContent } from "../services/ai/taxonomy-classifier";
import { recordAiInteraction } from "../services/ai/audit-trail";
import { extractTextFields, SOURCE_DOC_COLUMNS, type SourceDocRow } from "../services/documentText";

const router: IRouter = Router();
router.use(requireUser);

router.get("/status", (_req: Request, res: Response) => {
  res.json({ available: isAiAvailable() });
});

router.post("/generate-content", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const brandId = Number(body.brandId);
  const countryCode = typeof body.countryCode === "string" ? body.countryCode.trim() : "";
  const contentType = body.contentType === "non_promotional" ? "non_promotional" : "promotional";
  const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";

  if (!Number.isFinite(brandId)) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  if (countryCode.length !== 3) { res.status(400).json({ error: "invalid_country_code" }); return; }
  if (!instructions || instructions.length > 2000) { res.status(400).json({ error: "invalid_instructions" }); return; }

  try {
    const result = await generateContent(req.tenantDb!, {
      brandId, countryCode, contentType, instructions,
      // F2 — a persona_code (or a legacy free-text audience). Omitted leaves
      // the prompt exactly as it was before personas existed.
      audience: typeof body.audience === "string" ? body.audience : null,
      audit: { rawDb, tenantId: req.tenantId!, userId: req.session.userId ?? null },
    });
    res.json(result);
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: err.message });
      return;
    }
    if (err instanceof Error && /not found/.test(err.message)) {
      res.status(404).json({ error: "brand_not_found" });
      return;
    }
    throw err;
  }
});

// Phase 3 — brand voice + compliance scoring. Pure heuristic (see
// services/brandVoiceScoring.ts) — works with no ANTHROPIC_API_KEY.
router.post("/score-content", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const brandId = Number(body.brandId);
  const countryCode = typeof body.countryCode === "string" ? body.countryCode.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";

  if (!Number.isFinite(brandId)) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  if (countryCode.length !== 3) { res.status(400).json({ error: "invalid_country_code" }); return; }
  if (!text || text.length > 10_000) { res.status(400).json({ error: "invalid_text" }); return; }

  try {
    const result = await scoreContent(req.tenantDb!, { brandId, countryCode, text });
    res.json(result);
  } catch (err) {
    if (err instanceof Error && /not found/.test(err.message)) {
      res.status(404).json({ error: "brand_not_found" });
      return;
    }
    throw err;
  }
});

// Phase 6 — AI localization agent. Translates an approved document into
// another language/country and saves the result as a new linked draft (see
// services/aiLocalization.ts for the document_references substitution note).
router.post("/localize-document", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const documentId = Number(body.documentId);
  const targetLanguageName = typeof body.targetLanguageName === "string" ? body.targetLanguageName.trim() : "";
  const targetCountryCode = typeof body.targetCountryCode === "string" ? body.targetCountryCode.trim() : "";

  if (!Number.isFinite(documentId)) { res.status(400).json({ error: "invalid_document_id" }); return; }
  if (!targetLanguageName || targetLanguageName.length > 60) { res.status(400).json({ error: "invalid_target_language" }); return; }
  if (targetCountryCode.length !== 3) { res.status(400).json({ error: "invalid_country_code" }); return; }

  try {
    const result = await localizeDocument(rawDb, req.tenantDb!, req.tenantId!, {
      documentId, targetLanguageName, targetCountryCode, actingUserId: req.session.userId!,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: err.message });
      return;
    }
    if (err instanceof Error && /not found/.test(err.message)) {
      res.status(404).json({ error: "document_not_found" });
      return;
    }
    if (err instanceof Error && /parseable translation/.test(err.message)) {
      res.status(502).json({ error: "ai_response_invalid", detail: err.message });
      return;
    }
    throw err;
  }
});

// Phase 7 — AI content repurposing agent. Rewrites a document's approved
// text into a different format without inventing new claims (see
// services/aiRepurposing.ts).
router.post("/repurpose-content", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const documentId = Number(body.documentId);
  const targetFormat = typeof body.targetFormat === "string" ? body.targetFormat.trim() : "";
  const additionalInstructions = typeof body.additionalInstructions === "string" ? body.additionalInstructions.trim() : undefined;

  if (!Number.isFinite(documentId)) { res.status(400).json({ error: "invalid_document_id" }); return; }
  if (!targetFormat || targetFormat.length > 200) { res.status(400).json({ error: "invalid_target_format" }); return; }

  try {
    const result = await repurposeContent(req.tenantDb!, {
      documentId, targetFormat, additionalInstructions,
      audit: { rawDb, tenantId: req.tenantId!, userId: req.session.userId ?? null },
    });
    res.json(result);
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: err.message });
      return;
    }
    if (err instanceof Error && /not found/.test(err.message)) {
      res.status(404).json({ error: "document_not_found" });
      return;
    }
    throw err;
  }
});

// "Generate from Brief" — brand + country + content type + hand-picked
// approved claims -> a real document with a design_instance pre-filled from
// a matching template (see services/briefGenerator.ts).
router.post("/generate-from-brief", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const brandId = Number(body.brandId);
  const countryCode = typeof body.countryCode === "string" ? body.countryCode.trim() : "";
  const objectTypeId = Number(body.objectTypeId);
  const documentTypeId = Number(body.documentTypeId);
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  const claimIds = Array.isArray(body.claimIds) ? body.claimIds.map(Number).filter(Number.isFinite) : [];

  if (!Number.isFinite(brandId)) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  if (countryCode.length !== 3) { res.status(400).json({ error: "invalid_country_code" }); return; }
  if (!Number.isFinite(objectTypeId)) { res.status(400).json({ error: "invalid_object_type_id" }); return; }
  if (!Number.isFinite(documentTypeId)) { res.status(400).json({ error: "invalid_document_type_id" }); return; }
  if (!brief || brief.length > 2000) { res.status(400).json({ error: "invalid_brief" }); return; }
  if (claimIds.length === 0) { res.status(400).json({ error: "no_claims_selected" }); return; }

  try {
    const result = await generateFromBrief(rawDb, req.tenantDb!, req.tenantId!, {
      brandId, countryCode, objectTypeId, documentTypeId, brief, claimIds, actingUserId: req.session.userId!,
    });
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "brief_submitted",
      actorUserId: req.session.userId!,
      eventData: {
        brand_id: brandId,
        country_code: countryCode,
        document_type_id: documentTypeId,
        claim_count: claimIds.length,
      },
    });
    res.json(result);
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: err.message });
      return;
    }
    if (err instanceof Error && /not found|no approved claims/.test(err.message)) {
      res.status(404).json({ error: "not_found", detail: err.message });
      return;
    }
    throw err;
  }
});

// F8/F5 — auto-classify free text against the tenant's own taxonomy and
// suggest the rest of the document metadata. Suggestions only: nothing is
// written, and every id the model returns is checked back against the tenant's
// real reference data before it is returned (see the service's header).
router.post("/classify-content", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const documentId = Number(body.document_id);

  let source = text;
  if (!source && Number.isFinite(documentId)) {
    // An existing document may be the source. The spec suggested an asset id,
    // but `assets` in this schema holds files and metadata and no extracted
    // text — there is nothing to classify there. The document's current version
    // payload IS held as text, and services/documentText.ts already knows how
    // to pull the readable fields out of it (aiRepurposing uses the same pair).
    const doc = await req.tenantDb!.get<SourceDocRow>(
      `SELECT ${SOURCE_DOC_COLUMNS} FROM documents WHERE id = ?`, [documentId],
    );
    if (!doc) { res.status(404).json({ error: "document_not_found" }); return; }
    const version = doc.current_version_id
      ? await req.tenantDb!.get<{ data_json: string }>(
          "SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id],
        )
      : undefined;
    let data: Record<string, unknown> = {};
    if (version?.data_json) {
      try { data = JSON.parse(version.data_json) as Record<string, unknown>; } catch { data = {}; }
    }
    source = [doc.title, ...Object.values(extractTextFields(data))].join("\n\n").trim();
    if (!source) { res.status(404).json({ error: "document_has_no_text" }); return; }
  }
  if (!source) { res.status(400).json({ error: "invalid_text" }); return; }
  if (source.length > 50_000) { res.status(400).json({ error: "text_too_long" }); return; }

  try {
    const result = await classifyContent(req.tenantDb!, source, {
      hints: {
        brandId: Number.isFinite(Number(body.brand_id)) ? Number(body.brand_id) : null,
        countryCode: typeof body.country_code === "string" ? body.country_code : null,
        contentType: typeof body.content_type === "string" ? body.content_type : null,
      },
    });
    void recordAiInteraction(rawDb, {
      tenantId: req.tenantId!,
      userId: req.session.userId ?? null,
      surface: "taxonomy_classification",
      documentId: Number.isFinite(documentId) ? documentId : null,
      userPrompt: result.user_prompt,
      systemPrompt: result.system_prompt,
      sourceDataUsed: result.source_data_used,
      rawResponse: result.raw_response,
      parsedResponse: { suggestions: result.suggestions, values: result.values },
      modelUsed: result.model_used,
      responseTimeMs: result.response_time_ms,
    });
    res.json({
      suggestions: result.suggestions,
      values: result.values,
      model_used: result.model_used,
    });
  } catch (err) {
    if (err instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: err.message });
      return;
    }
    throw err;
  }
});

export default router;
