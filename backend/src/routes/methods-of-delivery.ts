import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";

const router: IRouter = Router();

router.use(requireUser);

interface MethodRow {
  id: number;
  name: string;
  slug: string;
  status: string;
}

router.get("/", async (req: Request, res: Response) => {
  const { active } = req.query;
  const where = active === "1" || active === "true" ? " WHERE status = 'active'" : "";
  const rows = await req.tenantDb!.all<MethodRow>(
    `SELECT id, name, slug, status FROM methods_of_delivery${where} ORDER BY name`,
  );
  res.json(rows);
});

export default router;
