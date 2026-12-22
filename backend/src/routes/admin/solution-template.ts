import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { db as rawDb } from "../../db/pg/index";
import {
  exportSolutionTemplate,
  importSolutionTemplate,
  type SolutionTemplate,
} from "../../services/solutionTemplate";

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } }); // 10 MB
const TENANT_ADMIN_SLUG = "tenant-admin";

const router: IRouter = Router();

// Tenant Admin guard — same pattern as routes/admin/users.ts
router.use(async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.session?.userId;
  if (!userId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const hasAdmin = await req.tenantDb!.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND r.slug = ?`,
    [userId, TENANT_ADMIN_SLUG],
  );
  if (!hasAdmin || hasAdmin.n === 0) {
    res.status(403).json({ error: "Tenant Admin role required to manage solution templates." });
    return;
  }
  next();
});

// GET /api/admin/solution-template/export?include_data=true|false
router.get("/export", async (req: Request, res: Response) => {
  const includeData = String(req.query.include_data ?? "false") === "true";
  const tenantId = req.tenantId!;
  const tenantRow = (await rawDb.get("SELECT slug FROM tenants WHERE id = ?", [tenantId])) as
    | { slug: string }
    | undefined;
  const tenantSlug = tenantRow?.slug ?? `tenant-${tenantId}`;
  const tpl = await exportSolutionTemplate(rawDb, tenantId, tenantSlug, includeData);

  const suffix = includeData ? "with-data" : "structure-only";
  const filename = `${tenantSlug}-solution-template-${suffix}.json`;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(JSON.stringify(tpl, null, 2));
});

// POST /api/admin/solution-template/import (multipart)
router.post("/import", upload.single("file"), async (req: Request, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: "file_required" });
    return;
  }
  let tpl: SolutionTemplate;
  try {
    tpl = JSON.parse(req.file.buffer.toString("utf8")) as SolutionTemplate;
  } catch {
    res.status(400).json({ error: "invalid_json" });
    return;
  }
  if (typeof tpl !== "object" || tpl == null || typeof tpl.template_version !== "number") {
    res.status(400).json({ error: "not_a_solution_template" });
    return;
  }
  try {
    const result = await importSolutionTemplate(rawDb, req.tenantId!, tpl, {
      actorId: req.session?.userId ?? null,
    });
    res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "import_failed";
    req.log?.error({ err }, "solution_template_import_failed");
    res.status(400).json({ error: "import_failed", detail: msg });
  }
});

export default router;
