import type { Request, Response, NextFunction } from "express";
import { hasCrmEmailApproverPermission } from "../services/crmEmailApprover";

/**
 * CRM Email is open to tenant admins and to holders of the `crm_email.approve` permission (the
 * publishers). A publisher is marked `res.locals.crmEmailReviewer`; the CRM email router then lets
 * them reach the publishing routes only. MLR reviewers decide in the review document (migration 182)
 * and need no access here.
 */
export async function requireCrmEmailAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = req.session?.userId;
  if (!userId || !req.tenantDb) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const admin = await req.tenantDb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND r.slug = 'tenant-admin'`,
    [userId],
  );
  if (admin && Number(admin.n) > 0) {
    next();
    return;
  }
  if (await hasCrmEmailApproverPermission(req.tenantDb, userId)) {
    res.locals.crmEmailReviewer = true;
    next();
    return;
  }
  res.status(403).json({ error: "Tenant Admin role or the CRM Email publish permission required." });
}
