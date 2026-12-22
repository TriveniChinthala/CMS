// ---------------------------------------------------------------------------
// Admin: Products (Reference Data > Products)
//
// GET    /api/admin/reference/products                 — list (?brand_id ?therapy_area_id ?molecule_id ?status ?search)
// GET    /api/admin/reference/products/:id             — one product, with its usage
// POST   /api/admin/reference/products                 — create
// PUT    /api/admin/reference/products/:id             — update
// POST   /api/admin/reference/products/:id/activate | deactivate
// DELETE /api/admin/reference/products/:id             — delete an unused product (409 "deactivate instead" when used)
//
// Mounted under /reference, behind requireTenantAdmin (routes/admin/index.ts). Every change is audited. The rules are
// in services/products.ts.
// ---------------------------------------------------------------------------

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../../db/pg/index.js";
import { writeAudit } from "../../../services/audit.js";
import {
  ProductError,
  createProduct,
  deleteProduct,
  getProduct,
  listProducts,
  parseProductInput,
  productUsage,
  setProductStatus,
  updateProduct,
  type Product,
  type ProductStatus,
} from "../../../services/products.js";
import { requireProductsEnabled } from "../../../services/productsFeature.js";

const router: IRouter = Router();
// The product master is a per-tenant feature (services/productsFeature.ts): 404 products_disabled while it is off.
router.use(requireProductsEnabled);

function parseId(raw: unknown): number | null {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function queryString(raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof ProductError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...(err.fields ? { details: { fields: err.fields } } : {}) });
    return;
  }
  throw err;
}

/** What an audit row keeps of a product (no key named plain `code`: the audit writer masks it). */
const snapshot = (p: Product) => ({
  brandId: p.brand_id,
  therapyAreaId: p.therapy_area_id,
  moleculeId: p.molecule_id,
  name: p.name,
  productCode: p.code,
  productType: p.product_type,
  skuVariant: p.sku_variant,
  status: p.status,
  startDate: p.start_date,
  endDate: p.end_date,
  launchDate: p.launch_date,
  maxSampleQty: p.max_sample_qty,
  minSampleQty: p.min_sample_qty,
});

async function audit(req: Request, action: string, id: number, before: Product | null, after: Product | null): Promise<void> {
  await writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action,
    targetType: "product",
    targetId: id,
    before: before ? snapshot(before) : undefined,
    after: after ? snapshot(after) : undefined,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    module: "reference_data",
    tenantId: req.tenantId,
  });
}

router.get("/", async (req: Request, res: Response): Promise<void> => {
  const status = queryString(req.query.status);
  res.json(
    await listProducts(req.tenantDb!, {
      brandId: parseId(req.query.brand_id),
      therapyAreaId: parseId(req.query.therapy_area_id),
      moleculeId: parseId(req.query.molecule_id),
      status: status === "active" || status === "inactive" ? (status as ProductStatus) : null,
      search: queryString(req.query.search),
    }),
  );
});

router.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const product = await getProduct(req.tenantDb!, id);
  if (!product) { res.status(404).json({ error: "product_not_found", message: "This product does not exist." }); return; }
  res.json({ ...product, usage: await productUsage(req.tenantDb!, id) });
});

router.post("/", async (req: Request, res: Response): Promise<void> => {
  try {
    const product = await createProduct(req.tenantDb!, parseProductInput(req.body));
    await audit(req, "product.created", product.id, null, product);
    res.status(201).json(product);
  } catch (err) {
    sendError(res, err);
  }
});

router.put("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    const { before, after, variantsUpdated } = await updateProduct(req.tenantDb!, id, parseProductInput(req.body));
    await audit(req, "product.updated", id, before, after);
    res.json({ ...after, variants_updated: variantsUpdated });
  } catch (err) {
    sendError(res, err);
  }
});

for (const [verb, status] of [["activate", "active"], ["deactivate", "inactive"]] as const) {
  router.post(`/:id/${verb}`, async (req: Request, res: Response): Promise<void> => {
    const id = parseId(req.params.id);
    if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
    try {
      const { before, after } = await setProductStatus(req.tenantDb!, id, status);
      await audit(req, `product.${verb}d`, id, before, after);
      res.json(after);
    } catch (err) {
      sendError(res, err);
    }
  });
}

router.delete("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    const removed = await deleteProduct(req.tenantDb!, id);
    await audit(req, "product.deleted", id, removed, null);
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
