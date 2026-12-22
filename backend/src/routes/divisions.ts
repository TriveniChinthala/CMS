import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { getDivisionScopeForUser } from "../services/document.js";

const router: IRouter = Router();

router.use(requireUser);

interface DivisionRow {
  id: number;
  name: string;
  slug: string;
  status: string;
}

// CMS-145: when tenant_settings.enforce_division_scope = 1, non-admin users
// only get their own division(s) + the shared "Common" division back — same
// scope rule already enforced on document read/my-tasks (getDivisionScopeForUser).
// Without this, every division picker (document creation, admin user editor)
// showed the tenant's full division list regardless of the setting.
router.get("/", async (req: Request, res: Response) => {
  const { active } = req.query;
  const where = active === "1" || active === "true" ? " WHERE status = 'active'" : "";
  const rows = await req.tenantDb!.all<DivisionRow>(
    `SELECT id, name, slug, status FROM divisions${where} ORDER BY name`,
  );
  const scope = await getDivisionScopeForUser(req.tenantDb!, req.session.userId!);
  res.json(scope === null ? rows : rows.filter((d) => scope.includes(d.id)));
});

export default router;
