import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";

const router: IRouter = Router();

router.use(requireUser);

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<{
    id: number;
    lifecycle_id: number;
    name: string;
    slug: string;
    order_index: number;
    lifecycle_name: string;
    lifecycle_is_active: number;
  }>(
    `SELECT s.id, s.lifecycle_id, s.name, s.slug, s.order_index,
            lc.name AS lifecycle_name, lc.is_active AS lifecycle_is_active
     FROM stages s
     JOIN lifecycles lc ON lc.id = s.lifecycle_id
     ORDER BY lc.name, s.order_index, s.id`,
  );
  res.json(
    rows.map((r) => ({
      id: r.id,
      lifecycle_id: r.lifecycle_id,
      name: r.name,
      slug: r.slug,
      order_index: r.order_index,
      lifecycle_name: r.lifecycle_name,
      lifecycle_is_active: !!r.lifecycle_is_active,
    })),
  );
});

export default router;
