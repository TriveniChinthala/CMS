// AI Feature 5 — reviewer summary + complexity rating.
//
// Mounted at root, BEFORE documentsRouter (see routes/index.ts) so it claims
// /documents/:id/ai-review-summary first.
//
// GET never 503s on a missing API key: the deterministic complexity half is
// real work that still runs, so the caller gets a row with the rating, the
// factors and an explanatory summary_text, plus ai_unavailable: true.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db as rawDb } from "../db/pg/index";
import { writeAudit } from "../services/audit";
import { canRead, getUserRoleIds, type DocumentRow } from "../services/document";
import { isAiAvailable } from "../services/aiClient";
import { getOrGenerateReviewSummary, generateReviewSummary } from "../services/ai/review-summary";

const router: IRouter = Router();
router.use(requireUser);

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, roleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  return doc;
}

router.get("/documents/:id/ai-review-summary", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const result = await getOrGenerateReviewSummary(rawDb, req.tenantId!, doc.id);
  res.json({ ...result, ai_available: isAiAvailable() });
});

router.post("/documents/:id/ai-review-summary/regenerate", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const result = await generateReviewSummary(rawDb, req.tenantId!, doc.id);
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "ai_review_summary.regenerated", targetType: "documents", targetId: doc.id,
    after: {
      tenant_id: req.tenantId,
      complexity_rating: result.complexity.rating,
      complexity_score: result.complexity.score,
      ai_unavailable: result.ai_unavailable,
    },
  });
  res.json({ ...result, regenerated: true, ai_available: isAiAvailable() });
});

export default router;
