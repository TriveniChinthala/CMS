import type { Request, Response, NextFunction } from "express";
import { getDesignerContext } from "../designer.js";
import { getUserRoleIds, isViewOnlyRole } from "../document.js";
import { hasAgentPermission } from "./permissions.js";
import { AgentStudioError } from "./agents.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";

export async function hasAgentAccess(tdb: TenantDb, user: number, ...permissions: string[]) {
  return !(await getDesignerContext(tdb, user)).isExternalDesigner &&
    !(await isViewOnlyRole(tdb, await getUserRoleIds(tdb, user))) &&
    await hasAgentPermission(tdb, user, ...permissions);
}

export function agentAccess(...permissions: string[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const tdb = req.tenantDb!,
      user = req.session.userId!;
    if (!(await hasAgentAccess(tdb, user, ...permissions))) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    next();
  };
}
export function studioErrors(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  if (err instanceof AgentStudioError) {
    res
      .status(err.status)
      .json({ error: err.code, detail: err.message, details: err.details });
    return;
  }
  next(err);
}
