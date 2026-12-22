import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";

const router: IRouter = Router();

router.use(requireUser);

interface LangRow {
  id: number;
  slug: string;
  name: string;
  country_association: string;
  countries_json: string | null;
  status: string;
  sort_order: number;
}

router.get("/", async (req: Request, res: Response) => {
  const { active } = req.query;
  const where = active === "1" || active === "true" ? " WHERE status = 'active'" : "";
  const rows = await req.tenantDb!.all<LangRow>(
    `SELECT id, slug, name, country_association, countries_json, status, sort_order
       FROM languages${where} ORDER BY sort_order ASC, name ASC`,
  );
  const result = rows.map((r) => ({
    ...r,
    countries: r.countries_json
      ? (() => { try { return JSON.parse(r.countries_json!) as string[]; } catch { return []; } })()
      : [],
  }));
  res.json(result);
});

export default router;
