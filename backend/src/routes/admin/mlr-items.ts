// Tenant-admin CRUD for individual MLR checklist items — the 484-item
// baseline (migration 039) is now just the initial seed, not a fixed list:
// admins can add a tenant-specific check, edit wording, or deactivate one
// here. Mounted at /api/admin/mlr-items behind requireTenantAdmin.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  listChecklistItems, getChecklistItem, createChecklistItem, updateChecklistItem, deleteChecklistItem,
} from "../../services/mlrChecklist";

const router: IRouter = Router();
const REVIEW_AREAS = ["Medical", "Legal", "Marketing", "Regulatory"];
const VALIDATION_TYPES = ["GROUND TRUTH-DEPENDENT", "RULE-BASED"];
const PRIORITIES = ["HIGH", "MEDIUM", "LOW"];

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId!,
    actorType: "user" as const,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

router.get("/", async (req: Request, res: Response) => {
  const reviewArea = typeof req.query.review_area === "string" ? req.query.review_area : undefined;
  res.json({ items: await listChecklistItems(req.tenantDb!, { reviewArea, includeInactive: true }) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const reviewArea = body.reviewArea;
  const section = typeof body.section === "string" ? body.section.trim() : "";
  const subSection = typeof body.subSection === "string" ? body.subSection.trim() : "";
  const checklistItem = typeof body.checklistItem === "string" ? body.checklistItem.trim() : "";
  const validationType = body.validationType;
  const priority = body.priority ?? "MEDIUM";

  if (!REVIEW_AREAS.includes(reviewArea)) { res.status(400).json({ error: "invalid_review_area" }); return; }
  if (!section || !subSection) { res.status(400).json({ error: "invalid_section" }); return; }
  if (!checklistItem || checklistItem.length > 1000) { res.status(400).json({ error: "invalid_checklist_item" }); return; }
  if (!VALIDATION_TYPES.includes(validationType)) { res.status(400).json({ error: "invalid_validation_type" }); return; }
  if (!PRIORITIES.includes(priority)) { res.status(400).json({ error: "invalid_priority" }); return; }

  const row = await createChecklistItem(req.tenantDb!, {
    reviewArea, section, subSection, checklistItem,
    needsGroundTruth: validationType === "GROUND TRUTH-DEPENDENT",
    groundTruthCategory: typeof body.groundTruthCategory === "string" ? body.groundTruthCategory : undefined,
    validationType, priority,
  });
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "mlr_item.created", targetType: "mlr_checklist_items", targetId: row.id,
    after: { tenant_id: req.tenantId, ...row },
  });
  res.status(201).json(row);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = req.body ?? {};
  if (body.priority !== undefined && !PRIORITIES.includes(body.priority)) { res.status(400).json({ error: "invalid_priority" }); return; }

  const before = await getChecklistItem(req.tenantDb!, id);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  const after = await updateChecklistItem(req.tenantDb!, id, {
    section: typeof body.section === "string" ? body.section.trim() : undefined,
    subSection: typeof body.subSection === "string" ? body.subSection.trim() : undefined,
    checklistItem: typeof body.checklistItem === "string" ? body.checklistItem.trim() : undefined,
    priority: body.priority,
    isActive: typeof body.isActive === "boolean" ? body.isActive : undefined,
  });
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "mlr_item.updated", targetType: "mlr_checklist_items", targetId: id, before, after,
  });
  res.json(after);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getChecklistItem(req.tenantDb!, id);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  await deleteChecklistItem(req.tenantDb!, id);
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "mlr_item.deleted", targetType: "mlr_checklist_items", targetId: id, before,
  });
  res.json({ ok: true });
});

export default router;
