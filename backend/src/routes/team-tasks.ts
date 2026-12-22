import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { teamsManagedBy, getTeamQueue, listTeams } from "../services/taskPriority.js";
import { isTenantAdmin, getUserRoleIds } from "../services/document.js";

const router: IRouter = Router();
router.use(requireUser);

// ---------------------------------------------------------------------------
// GET /api/team-tasks[?team_id=N]
//
// Per-member workload for a reviewer team. Visible to that team's manager;
// tenant admins can read any team (oversight, consistent with canRead Path 0).
// Returns { teams: [...] } so the client can render a team selector, plus the
// selected team's queue.
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const roleIds = await getUserRoleIds(req.tenantDb!, userId);
  const admin = await isTenantAdmin(req.tenantDb!, roleIds);

  const visibleTeams = admin
    ? (await listTeams(req.tenantDb!)).filter((t) => t.is_active)
    : await teamsManagedBy(req.tenantDb!, userId);

  if (visibleTeams.length === 0) {
    res.status(403).json({
      error: "not_a_team_manager",
      message: "You do not manage a reviewer team.",
    });
    return;
  }

  const requested = Number(req.query.team_id);
  const team = Number.isFinite(requested)
    ? visibleTeams.find((t) => t.id === requested)
    : visibleTeams[0];
  if (!team) { res.status(404).json({ error: "not_found" }); return; }

  const queue = await getTeamQueue(req.tenantDb!, team.id);
  if (!queue) { res.status(404).json({ error: "not_found" }); return; }

  res.json({
    teams: visibleTeams.map((t) => ({ id: t.id, name: t.name })),
    ...queue,
  });
});

export default router;
