import { Router, type IRouter, type Request, type Response } from "express";
import { listAllForTenant, displayStatus } from "../../services/delegation";

const router: IRouter = Router();

// GET /api/admin/delegations — full tenant-wide audit (gated by requireTenantAdmin at parent).
router.get("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const today = new Date().toISOString().slice(0, 10);
  const all = await listAllForTenant(tdb);
  res.json(all.map((d) => ({ ...d, display_status: displayStatus(d, today) })));
});

export default router;
