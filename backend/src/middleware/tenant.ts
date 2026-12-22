import type { Request, Response, NextFunction } from "express";
import { db } from "../db/pg/index";
import { getTenantDb } from "../db/pg/tenantDb";

export function requireTenant(req: Request, res: Response, next: NextFunction): void {
  const tenantId = req.session?.tenantId;

  if (!tenantId) {
    res.status(401).json({ error: "no_tenant" });
    return;
  }

  req.tenantId = tenantId;
  req.tenantDb = getTenantDb(db, tenantId);
  next();
}
