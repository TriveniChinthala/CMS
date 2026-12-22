// Tenant-admin email configuration is retired. Super Admin owns per-tenant
// email transport at /api/platform/tenants/:id/email-config.
//
// Any leftover tenant-admin call is rejected so credentials cannot be
// read or written from the tenant Admin Console.

import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

router.use((_req: Request, res: Response) => {
  res.status(403).json({ error: "email_config_platform_only" });
});

export default router;
