// Tenant-admin CRUD for the compliance-screening flagged-term list (see
// services/complianceScreen.ts / complianceScreeningTerms.ts). Mounted at
// /api/admin/compliance-terms behind requireTenantAdmin.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import { listScreeningTerms, addScreeningTerm, deleteScreeningTerm } from "../../services/complianceScreeningTerms";

const router: IRouter = Router();

router.get("/", async (req: Request, res: Response) => {
  res.json({ terms: await listScreeningTerms(req.tenantDb!) });
});

router.post("/", async (req: Request, res: Response) => {
  const term = typeof req.body?.term === "string" ? req.body.term.trim() : "";
  if (!term || term.length > 100) { res.status(400).json({ error: "invalid_term" }); return; }
  try {
    const row = await addScreeningTerm(req.tenantDb!, term);
    await writeAudit(rawDb, {
      actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
      action: "compliance_term.created", targetType: "compliance_screening_terms", targetId: row.id,
      after: { tenant_id: req.tenantId, term: row.term },
    });
    res.status(201).json(row);
  } catch (err) {
    if (err instanceof Error && err.message === "term_exists") {
      res.status(409).json({ error: "term_exists" });
      return;
    }
    throw err;
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const deleted = await deleteScreeningTerm(req.tenantDb!, id);
  if (!deleted) { res.status(404).json({ error: "not_found" }); return; }
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    action: "compliance_term.deleted", targetType: "compliance_screening_terms", targetId: id,
  });
  res.json({ ok: true });
});

export default router;
