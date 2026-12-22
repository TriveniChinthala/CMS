import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";

/**
 * GET /api/users — lightweight picker endpoint.
 *
 * Auth: any logged-in tenant user (NOT admin-gated; distinct from
 *       /api/admin/users which is Tenant Admin only).
 * Returns: Array<{ id, name, email }> for active users in the tenant,
 *          ordered by name ASC. Deliberately minimal — no roles, no
 *          last_login, no created_at, no password_hash. Picker UIs only.
 *
 * Closes polish backlog (a).
 */
const router: IRouter = Router();

router.use(requireUser);

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<{ id: number; name: string; email: string }>(
    `SELECT id, name, email FROM users
      WHERE status = 'active'
      ORDER BY name ASC`,
  );
  res.json(rows);
});

export default router;
