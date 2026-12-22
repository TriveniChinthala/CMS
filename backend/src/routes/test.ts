import { Router, type IRouter, type Request, type Response } from "express";
import { requireTenant } from "../middleware/tenant";

const router: IRouter = Router();

router.get("/test/tenant-scoped", requireTenant, async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<{ count: number }>(
    // `count` is a reserved word in node-sql-parser; quote the alias.
    'SELECT COUNT(*) AS "count" FROM users',
  );
  res.json({ tenantId: req.tenantId, userCount: rows[0]?.count ?? 0 });
});

// Verifies Sentry end to end: the thrown error reaches app.ts's global error
// handler, which calls Sentry.captureException with this request's real
// user_id/tenant_id. A no-op (200 never returned, just a 500 as normal) when
// SENTRY_DSN is unset.
router.get("/test/sentry-check", requireTenant, () => {
  throw new Error("Deliberate test error for Sentry verification");
});

export default router;
