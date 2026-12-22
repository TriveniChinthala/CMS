import type { Request, Response, NextFunction } from "express";

const TENANT_ADMIN_SLUG = "tenant-admin";

export async function requireTenantAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = req.session?.userId;
  if (!userId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  if (!req.tenantDb) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const row = await req.tenantDb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND r.slug = ?`,
    [userId, TENANT_ADMIN_SLUG],
  );
  if (!row || row.n === 0) {
    res.status(403).json({ error: "Tenant Admin role required." });
    return;
  }
  next();
}
