// Section C — MLR checklist item browsing. Session-authenticated (any
// tenant user), mounted at /api/mlr.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { listChecklistItems, getChecklistItem } from "../services/mlrChecklist";

const router: IRouter = Router();
router.use(requireUser);

router.get("/items", async (req: Request, res: Response) => {
  const reviewArea = typeof req.query.review_area === "string" ? req.query.review_area : undefined;
  const section = typeof req.query.section === "string" ? req.query.section : undefined;
  res.json({ items: await listChecklistItems(req.tenantDb!, { reviewArea, section }) });
});

router.get("/items/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const item = await getChecklistItem(req.tenantDb!, id);
  if (!item) { res.status(404).json({ error: "not_found" }); return; }
  res.json(item);
});

export default router;
