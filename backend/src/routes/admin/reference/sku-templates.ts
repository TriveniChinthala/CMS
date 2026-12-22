// ---------------------------------------------------------------------------
// Admin: SKU code templates (Reference Data > SKU Code Templates)
//
// GET    /api/admin/reference/sku-templates              — the templates, with the placeholders the dialog offers
// GET    /api/admin/reference/sku-templates/:id          — one template
// POST   /api/admin/reference/sku-templates              — add a template
// PUT    /api/admin/reference/sku-templates/:id          — change a template (only SKUs created later follow it)
// POST   /api/admin/reference/sku-templates/:id/activate | deactivate
// DELETE /api/admin/reference/sku-templates/:id          — delete an unused template (409 when SKUs were made from it)
// POST   /api/admin/reference/sku-templates/example      — the "Example" line and the problems of a template string
//
// Mounted under /reference, behind requireTenantAdmin (routes/admin/index.ts). Every change is audited.
// ---------------------------------------------------------------------------

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../../db/pg/index.js";
import { writeAudit } from "../../../services/audit.js";
import {
  SAMPLE_SKU_INPUT,
  SKU_CODE_MAX_LENGTH,
  SKU_PLACEHOLDERS,
  SkuCodeError,
  createSkuTemplate,
  deleteSkuTemplate,
  exampleSkuCode,
  getSkuTemplate,
  listSkuTemplates,
  normaliseSkuTemplate,
  parseSkuTemplateInput,
  setSkuTemplateActive,
  skuTemplateProblems,
  updateSkuTemplate,
  type SkuCodeTemplate,
} from "../../../services/skuCodeTemplates.js";

const router: IRouter = Router();

function parseId(raw: string | string[] | undefined): number | null {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof SkuCodeError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...(err.fields ? { details: { fields: err.fields } } : {}) });
    return;
  }
  throw err;
}

/** What an audit row keeps of a template (no key named plain `code`: the audit writer masks it). */
const snapshot = (t: SkuCodeTemplate) => ({ name: t.name, templateString: t.template_string, isActive: t.is_active });

async function audit(req: Request, action: string, id: number, before: SkuCodeTemplate | null, after: SkuCodeTemplate | null): Promise<void> {
  await writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action,
    targetType: "sku_code_template",
    targetId: id,
    before: before ? snapshot(before) : undefined,
    after: after ? snapshot(after) : undefined,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    module: "reference_data",
    tenantId: req.tenantId,
  });
}

router.get("/", async (req: Request, res: Response): Promise<void> => {
  res.json({
    rows: await listSkuTemplates(req.tenantDb!),
    // What the dialog needs to draw its chips and its Example line.
    placeholders: SKU_PLACEHOLDERS,
    sample: { brand: SAMPLE_SKU_INPUT.brand, sku_variant: SAMPLE_SKU_INPUT.variant },
    max_code_length: SKU_CODE_MAX_LENGTH,
  });
});

// The Example line and the problems of a template string, as the server judges them (the dialog calls this as you type).
router.post("/example", (req: Request, res: Response): void => {
  const raw = (req.body ?? {}).template_string;
  const problems = skuTemplateProblems(raw);
  let example: string | null = null;
  if (problems.length === 0) {
    try {
      example = exampleSkuCode(raw as string);
    } catch {
      example = null;
    }
  }
  res.json({
    ok: problems.length === 0,
    example,
    problems,
    // What would be stored: trimmed, placeholders in upper case.
    template_string: typeof raw === "string" ? normaliseSkuTemplate(raw) : "",
  });
});

router.post("/", async (req: Request, res: Response): Promise<void> => {
  try {
    const template = await createSkuTemplate(req.tenantDb!, parseSkuTemplateInput(req.body));
    await audit(req, "sku_template.created", template.id, null, template);
    res.status(201).json(template);
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const template = await getSkuTemplate(req.tenantDb!, id);
  if (!template) {
    res.status(404).json({ error: "sku_template_not_found", message: "This SKU code template does not exist." });
    return;
  }
  res.json(template);
});

router.put("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    const { before, after } = await updateSkuTemplate(req.tenantDb!, id, parseSkuTemplateInput(req.body));
    await audit(req, "sku_template.updated", id, before, after);
    res.json(after);
  } catch (err) {
    sendError(res, err);
  }
});

for (const [verb, active] of [["activate", true], ["deactivate", false]] as const) {
  router.post(`/:id/${verb}`, async (req: Request, res: Response): Promise<void> => {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }
    try {
      const { before, after } = await setSkuTemplateActive(req.tenantDb!, id, active);
      await audit(req, `sku_template.${verb}d`, id, before, after);
      res.json(after);
    } catch (err) {
      sendError(res, err);
    }
  });
}

router.delete("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    const removed = await deleteSkuTemplate(req.tenantDb!, id);
    await audit(req, "sku_template.deleted", id, removed, null);
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
