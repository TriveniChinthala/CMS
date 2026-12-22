import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";

const router: IRouter = Router();
router.use(requireUser);

interface SkuRow {
  id: number;
  brand_id: number;
  code: string;
  label: string;
  strength: string | null;
  dosage_form: string | null;
  pack_size: string | null;
  is_active: number;
  code_mode: "system" | "custom";
  product_id: number | null;
  product_name: string | null;
  product_code: string | null;
  sku_variant: string | null;
}

// Product fields by scalar subquery (the tenantDb rewriter would turn a LEFT JOIN on an optional product into an inner join).
// The variant label is the SKU's own (skus.sku_variant, migration 166).
const SELECT =
  `SELECT s.id, s.brand_id, s.code, s.label, s.strength, s.dosage_form, s.pack_size, s.is_active, s.code_mode, s.product_id,
          (SELECT p.name FROM products p WHERE p.id = s.product_id) AS product_name,
          (SELECT p.code FROM products p WHERE p.id = s.product_id) AS product_code,
          s.sku_variant
     FROM skus s`;

// GET /api/skus?brand_id=X — list active SKUs for a brand (tenant-scoped).
// Used by the create-doc wizard to populate the brand-gated SKU dropdown. Each row says whether it is a System or a
// Custom SKU and which product row (if any) it belongs to.
router.get("/", async (req: Request, res: Response) => {
  const brandIdRaw = req.query.brand_id;
  if (brandIdRaw == null || brandIdRaw === "") {
    // No brand → empty list (wizard disables the field until brand is picked).
    res.json([]);
    return;
  }
  const brandId = Number(brandIdRaw);
  if (!Number.isFinite(brandId)) {
    res.status(400).json({ error: "invalid_brand_id" });
    return;
  }
  const rows = await req.tenantDb!.all<SkuRow>(
    `${SELECT}
      WHERE s.brand_id = ? AND s.is_active = 1
      ORDER BY s.code ASC`,
    [brandId],
  );
  res.json(rows);
});

// GET /api/skus/:id — single SKU detail.
router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<SkuRow>(`${SELECT} WHERE s.id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(row);
});

export default router;
