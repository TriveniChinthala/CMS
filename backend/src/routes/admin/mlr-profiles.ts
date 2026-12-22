// Section C — MLR checklist profile management (which of the 484 items
// apply to each content subtype). Mounted at /api/admin/mlr-profiles behind
// requireTenantAdmin.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";

const router: IRouter = Router();

interface ProfileRow {
  id: number;
  subtype_code: string;
  checklist_item_ids: number[];
  is_default: number;
}

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<ProfileRow>(
    "SELECT id, subtype_code, checklist_item_ids, is_default FROM mlr_checklist_profiles ORDER BY subtype_code",
  );
  res.json({ profiles: rows.map((r) => ({ ...r, item_count: r.checklist_item_ids.length })) });
});

router.put("/:subtypeCode", async (req: Request, res: Response) => {
  const subtypeCode = req.params.subtypeCode;
  const itemIds = req.body?.checklistItemIds;
  if (!Array.isArray(itemIds) || !itemIds.every((n) => Number.isInteger(n))) {
    res.status(400).json({ error: "invalid_checklist_item_ids" });
    return;
  }
  const before = await req.tenantDb!.get<ProfileRow>(
    "SELECT id, subtype_code, checklist_item_ids, is_default FROM mlr_checklist_profiles WHERE subtype_code = ?",
    [subtypeCode],
  );
  const after = await req.tenantDb!.get<ProfileRow>(
    `INSERT INTO mlr_checklist_profiles (subtype_code, checklist_item_ids, is_default)
     VALUES (?, ?, 0)
     ON CONFLICT (tenant_id, subtype_code) DO UPDATE SET checklist_item_ids = excluded.checklist_item_ids, is_default = 0
     RETURNING id, subtype_code, checklist_item_ids, is_default`,
    [subtypeCode, JSON.stringify(itemIds)],
  );
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    action: "mlr_profile.updated", targetType: "mlr_checklist_profiles", targetId: after!.id,
    before, after,
  });
  res.json(after);
});

export default router;
