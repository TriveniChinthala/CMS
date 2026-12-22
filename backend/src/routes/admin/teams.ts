import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../../middleware/auth.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import {
  listTeams,
  createTeam,
  updateTeam,
  addTeamMember,
  removeTeamMember,
  listTeamMembers,
  TaskAssignmentError,
} from "../../services/taskPriority.js";

// Reviewer team administration (migration 051). Tenant-admin only — team
// membership decides who appears in the team queue and who may be handed work.

/**
 * Shared schemas for this router. swagger-jsdoc merges `components.schemas`
 * out of every `@openapi` block it finds, so a block like this is how you
 * declare a reusable type next to the code that produces it.
 *
 * @openapi
 * components:
 *   schemas:
 *     ReviewerTeam:
 *       type: object
 *       required: [id, tenant_id, name, manager_user_id, is_active, created_at]
 *       properties:
 *         id:
 *           type: integer
 *         tenant_id:
 *           type: integer
 *         name:
 *           type: string
 *         manager_user_id:
 *           type: integer
 *         description:
 *           type: string
 *           nullable: true
 *         is_active:
 *           type: boolean
 *         created_at:
 *           type: string
 *         manager_name:
 *           type: string
 *           nullable: true
 *           description: Denormalized display name of the manager, for list views.
 *         member_count:
 *           type: integer
 *           description: Current membership count.
 *     ReviewerTeamMember:
 *       type: object
 *       required: [user_id, name, email, joined_at]
 *       properties:
 *         user_id:
 *           type: integer
 *         name:
 *           type: string
 *         email:
 *           type: string
 *         joined_at:
 *           type: string
 */
const router: IRouter = Router();
router.use(requireUser);
router.use(requireTenantAdmin);

function fail(res: Response, e: unknown): void {
  if (e instanceof TaskAssignmentError) {
    res.status(400).json({ error: "team_invalid", message: e.message });
    return;
  }
  res.status(500).json({ error: (e as Error).message });
}

/**
 * WORKED EXAMPLE of the opt-in `@openapi` annotation pattern.
 *
 * `pnpm exec tsx scripts/generate-openapi-fragment.ts` collects every
 * `@openapi` block under src/routes/ into lib/api-spec/generated.openapi.yaml.
 * That fragment is a SUPPLEMENT: the hand-maintained openapi.yaml stays the
 * source of truth for everything already in it, and nothing regenerates it.
 *
 * Paths here are written relative to the `/api` server, exactly as in
 * openapi.yaml — they are also reachable at /api/v1/... via the alias in
 * app.ts, which the spec's `servers:` block documents once rather than
 * duplicating on every path.
 *
 * @openapi
 * /admin/teams:
 *   get:
 *     tags: [adminTeams]
 *     summary: List reviewer teams
 *     description: >-
 *       Every reviewer team in the tenant, active first then by name, each with
 *       its manager's display name and current member count. Tenant Admin only.
 *     responses:
 *       "200":
 *         description: The tenant's reviewer teams.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: "#/components/schemas/ReviewerTeam"
 *       "401":
 *         description: Not signed in.
 *       "403":
 *         description: Not a Tenant Admin.
 */
router.get("/", async (req: Request, res: Response) => {
  res.json(await listTeams(req.tenantDb!));
});

/**
 * @openapi
 * /admin/teams:
 *   post:
 *     tags: [adminTeams]
 *     summary: Create a reviewer team
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, manager_user_id]
 *             properties:
 *               name:
 *                 type: string
 *                 description: Display name; must be unique within the tenant.
 *               manager_user_id:
 *                 type: integer
 *                 description: >-
 *                   The user who owns this team's queue. Being a manager is
 *                   what grants access to GET /team-tasks.
 *               description:
 *                 type: string
 *                 nullable: true
 *     responses:
 *       "201":
 *         description: Created.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: integer
 *       "400":
 *         description: Missing name/manager_user_id, or the team is invalid.
 *       "403":
 *         description: Not a Tenant Admin.
 */
router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { name?: unknown; manager_user_id?: unknown; description?: unknown };
  const managerUserId = Number(body.manager_user_id);
  if (typeof body.name !== "string" || !Number.isFinite(managerUserId)) {
    res.status(400).json({ error: "name and manager_user_id are required" }); return;
  }
  try {
    const id = await createTeam(req.tenantDb!, {
      name: body.name,
      managerUserId,
      description: typeof body.description === "string" ? body.description : null,
    });
    res.status(201).json({ id });
  } catch (e) { fail(res, e); }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as {
    name?: unknown; manager_user_id?: unknown; description?: unknown; is_active?: unknown;
  };
  try {
    await updateTeam(req.tenantDb!, id, {
      name: typeof body.name === "string" ? body.name : undefined,
      managerUserId: Number.isFinite(Number(body.manager_user_id)) ? Number(body.manager_user_id) : undefined,
      description: body.description === undefined ? undefined : (body.description as string | null),
      isActive: typeof body.is_active === "boolean" ? body.is_active : undefined,
    });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

/**
 * @openapi
 * /admin/teams/{id}/members:
 *   get:
 *     tags: [adminTeams]
 *     summary: List a reviewer team's members
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         schema:
 *           type: integer
 *         description: Reviewer team id.
 *     responses:
 *       "200":
 *         description: >-
 *           The team's members, ordered by name. An unknown team id returns an
 *           empty array rather than a 404 — the caller is a Tenant Admin
 *           browsing their own tenant, so there is nothing to disclose.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: "#/components/schemas/ReviewerTeamMember"
 *       "400":
 *         description: The id was not a number.
 *       "403":
 *         description: Not a Tenant Admin.
 */
router.get("/:id/members", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json(await listTeamMembers(req.tenantDb!, id));
});

router.post("/:id/members", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const userId = Number((req.body ?? {}).user_id);
  if (!Number.isFinite(id) || !Number.isFinite(userId)) {
    res.status(400).json({ error: "user_id is required" }); return;
  }
  try {
    await addTeamMember(req.tenantDb!, id, userId);
    res.status(201).json({ ok: true });
  } catch (e) { fail(res, e); }
});

router.delete("/:id/members/:userId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const userId = Number(req.params.userId);
  if (!Number.isFinite(id) || !Number.isFinite(userId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  try {
    await removeTeamMember(req.tenantDb!, id, userId);
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

export default router;
