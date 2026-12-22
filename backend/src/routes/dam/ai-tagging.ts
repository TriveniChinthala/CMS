import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { isAiAvailable } from "../../services/aiClient.js";
import { autoTagImage, getStoredAiAnalysis } from "../../services/dam/ai-tagger.js";

const router: IRouter = Router();

function assetIdOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// POST /api/dam/assets/:id/retag — re-run vision tagging for one image.
router.post("/assets/:id/retag", async (req: Request, res: Response) => {
  const assetId = assetIdOf(req);
  if (!assetId) { res.status(400).json({ error: "invalid_id" }); return; }
  const exists = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM assets WHERE id = ?", [assetId],
  );
  if (!exists) { res.status(404).json({ error: "not_found" }); return; }
  if (!isAiAvailable()) {
    res.status(503).json({ error: "ai_unavailable", message: "ANTHROPIC_API_KEY is not configured." });
    return;
  }
  const outcome = await autoTagImage(rawDb, req.tenantId!, assetId);
  if (outcome.status === "skipped") {
    res.status(422).json({ error: "retag_skipped", reason: outcome.reason });
    return;
  }
  res.json({ status: "tagged", analysis: outcome.analysis });
});

// GET /api/dam/assets/:id/ai-analysis — stored vision results for one asset.
router.get("/assets/:id/ai-analysis", async (req: Request, res: Response) => {
  const assetId = assetIdOf(req);
  if (!assetId) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await getStoredAiAnalysis(rawDb, req.tenantId!, assetId);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  const meta = (row.extracted_metadata ?? {}) as Record<string, unknown>;
  res.json({
    ai_tags: row.ai_tags ?? [],
    ai_description: row.ai_description,
    tags: row.tags ?? [],
    asset_type: row.asset_type,
    dominant_colors: row.dominant_colors ?? [],
    contains_text: meta.ai_contains_text ?? null,
    text_content: meta.ai_text_content ?? null,
    contains_people: meta.ai_contains_people ?? null,
    medical_content: meta.ai_medical_content ?? null,
    ai_available: isAiAvailable(),
  });
});

export default router;
