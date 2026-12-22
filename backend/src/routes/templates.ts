// Phase 4 — visual template editor + PDF generation. Session-authenticated,
// mounted at /api/templates. Any tenant user may author templates (same
// visibility as Documents); rendering never mutates a document — it's a
// standalone export tool.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import {
  listTemplates, getTemplate, createTemplate, updateTemplate, deleteTemplate, renderTemplateToPdf,
} from "../services/contentTemplates";

const router: IRouter = Router();
router.use(requireUser);

router.get("/", async (req: Request, res: Response) => {
  res.json({ templates: await listTemplates(req.tenantDb!) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 200) { res.status(400).json({ error: "invalid_name" }); return; }
  const brandId = body.brandId != null ? Number(body.brandId) : null;
  const canvasWidth = Number.isInteger(body.canvasWidth) ? body.canvasWidth : 800;
  const canvasHeight = Number.isInteger(body.canvasHeight) ? body.canvasHeight : 1035;
  const template = await createTemplate(req.tenantDb!, {
    name, brandId, canvasWidth, canvasHeight, createdBy: req.session.userId!,
  });
  res.status(201).json(template);
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const template = await getTemplate(req.tenantDb!, id);
  if (!template) { res.status(404).json({ error: "not_found" }); return; }
  res.json(template);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = req.body ?? {};
  const name = body.name !== undefined ? String(body.name).trim() : undefined;
  if (name !== undefined && (!name || name.length > 200)) { res.status(400).json({ error: "invalid_name" }); return; }
  const canvasJson = body.canvasJson !== undefined && typeof body.canvasJson === "object" ? body.canvasJson : undefined;
  const template = await updateTemplate(req.tenantDb!, id, { name, canvasJson });
  if (!template) { res.status(404).json({ error: "not_found" }); return; }
  res.json(template);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const deleted = await deleteTemplate(req.tenantDb!, id);
  if (!deleted) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ ok: true });
});

router.post("/:id/render-pdf", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const template = await getTemplate(req.tenantDb!, id);
  if (!template) { res.status(404).json({ error: "not_found" }); return; }
  const fieldValues: Record<string, string> = {};
  const raw = req.body?.fieldValues;
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") fieldValues[k] = v;
    }
  }
  const pdfBytes = await renderTemplateToPdf(template, fieldValues);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${template.name.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf"`);
  res.send(Buffer.from(pdfBytes));
});

export default router;
