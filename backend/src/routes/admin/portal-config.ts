import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import { getPortalConfig, updatePortalConfig } from "../../services/dam/portal.js";

const router: IRouter = Router();
router.use(requireTenantAdmin);

router.get("/config", async (req: Request, res: Response) => {
  res.json({ config: await getPortalConfig(rawDb, req.tenantId!) });
});

router.put("/config", async (req: Request, res: Response) => {
  res.json({
    config: await updatePortalConfig(rawDb, req.tenantId!, (req.body ?? {}) as Record<string, unknown>),
  });
});

export default router;
