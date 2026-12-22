import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { getProduct, listProductsForForm } from "../services/products.js";
import { requireProductsEnabled } from "../services/productsFeature.js";

// Read-only product lists for forms (document create and edit, the SKU form, the Approved Email form).
// Any signed-in user of the tenant; tenant-scoped through req.tenantDb.
const router: IRouter = Router();
router.use(requireUser);
// The product master is a per-tenant feature: 404 products_disabled while the tenant has it off.
router.use(requireProductsEnabled);

function one(raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// GET /api/products?brand_id=&name=&status=active|inactive|all
// The brand's products ordered by name then variant; active ones unless status says otherwise. No brand gives [].
router.get("/", async (req: Request, res: Response): Promise<void> => {
  const brandRaw = one(req.query.brand_id);
  if (!brandRaw) { res.json([]); return; }
  const brandId = Number(brandRaw);
  if (!Number.isInteger(brandId) || brandId <= 0) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  const status = one(req.query.status);
  if (status && status !== "active" && status !== "inactive" && status !== "all") {
    res.status(400).json({ error: "invalid_status" });
    return;
  }
  res.json(await listProductsForForm(req.tenantDb!, {
    brandId,
    name: one(req.query.name),
    status: (status as "active" | "inactive" | "all" | null) ?? "active",
  }));
});

// GET /api/products/:id — one product (any status), for showing what a document or SKU holds.
router.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const product = await getProduct(req.tenantDb!, id);
  if (!product) { res.status(404).json({ error: "not_found" }); return; }
  res.json(product);
});

export default router;
