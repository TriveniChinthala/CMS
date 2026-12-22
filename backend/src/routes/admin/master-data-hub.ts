// ---------------------------------------------------------------------------
// Master Data hub: read-only endpoints (Admin Console > Master Data)
//
// GET /api/admin/master-data/inventory            one row per master data type: total, active, inactive, last changed
// GET /api/admin/master-data/quality              the data quality checks with their counts
// GET /api/admin/master-data/quality/:check       the records behind one check
// GET /api/admin/master-data/tree                 the children of a node (no parent = the top-level therapy areas)
// GET /api/admin/master-data/products-grid        the Products sheet layout, filtered, sorted and paged
// GET /api/admin/master-data/products-grid/export the same rows as .csv or .xlsx, with the Products sheet headers
// GET /api/admin/master-data/changes              the last 20 changes to master data (?type=), and the last import
//
// Mounted by routes/admin/master-data.ts after its Tenant Admin guard. Nothing here writes: creating and editing go
// through the existing /api/admin/reference endpoints. All reads are tenant-scoped (services/masterDataHub.ts).
// ---------------------------------------------------------------------------

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import {
  CHANGES_LIMIT,
  MASTER_DATA_TYPES,
  PRODUCT_GRID_COLUMNS,
  TREE_PARENT_TYPES,
  exportProductsGrid,
  isGridKey,
  isQualityCheckKey,
  lastImport,
  masterDataInventory,
  qualityChecks,
  qualityRecords,
  queryProductsGrid,
  recentChanges,
  treeChildren,
  treeRoots,
  typeDef,
  type GridKey,
  type GridQuery,
  type TreeNodeType,
} from "../../services/masterDataHub";
import { requireProductsEnabled } from "../../services/productsFeature";

const router: IRouter = Router();

function one(raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function positiveInt(raw: unknown): number | null {
  const s = one(raw);
  if (s === null || !/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

router.get("/inventory", async (req: Request, res: Response): Promise<void> => {
  res.json({ types: await masterDataInventory(req.tenantDb!, rawDb, req.tenantId!) });
});

router.get("/quality", async (req: Request, res: Response): Promise<void> => {
  res.json({ checks: await qualityChecks(req.tenantDb!) });
});

router.get("/quality/:check", async (req: Request, res: Response): Promise<void> => {
  const key = String(req.params.check ?? "");
  if (!isQualityCheckKey(key)) {
    res.status(404).json({ error: "unknown_check" });
    return;
  }
  res.json(await qualityRecords(req.tenantDb!, key));
});

// ?parent_type=therapy_area|molecule|brand|product &parent_id=<id> [&molecule_id=<id>: the molecule a brand was opened under]
router.get("/tree", async (req: Request, res: Response): Promise<void> => {
  const parentType = one(req.query.parent_type);
  if (!parentType) {
    res.json({ nodes: await treeRoots(req.tenantDb!) });
    return;
  }
  const parentId = positiveInt(req.query.parent_id);
  if (!TREE_PARENT_TYPES.includes(parentType as TreeNodeType) || !parentId) {
    res.status(400).json({ error: "invalid_parent" });
    return;
  }
  res.json({
    nodes: await treeChildren(req.tenantDb!, {
      type: parentType as TreeNodeType,
      id: parentId,
      molecule_id: positiveInt(req.query.molecule_id),
    }),
  });
});

/** The grid's parameters: ?search= &sort=<column> &dir=asc|desc &page= &page_size= and one ?f_<column>= per column filter. */
function gridQuery(req: Request): GridQuery {
  const filters: Partial<Record<GridKey, string>> = {};
  for (const c of PRODUCT_GRID_COLUMNS) {
    const v = one(req.query[`f_${c.key}`]);
    if (v) filters[c.key] = v;
  }
  const sort = one(req.query.sort);
  return {
    search: one(req.query.search),
    filters,
    sort: sort && isGridKey(sort) ? sort : null,
    dir: one(req.query.dir) === "desc" ? "desc" : "asc",
    page: positiveInt(req.query.page) ?? 1,
    pageSize: positiveInt(req.query.page_size) ?? 50,
  };
}

// The products grid exists only for a tenant with the product master on (services/productsFeature.ts).
router.get("/products-grid", requireProductsEnabled, async (req: Request, res: Response): Promise<void> => {
  res.json(await queryProductsGrid(req.tenantDb!, gridQuery(req)));
});

router.get("/products-grid/export", requireProductsEnabled, async (req: Request, res: Response): Promise<void> => {
  const format = one(req.query.format)?.toLowerCase() ?? "xlsx";
  if (format !== "csv" && format !== "xlsx") {
    res.status(400).json({ error: "unsupported_format", detail: "format must be xlsx or csv" });
    return;
  }
  const file = await exportProductsGrid(req.tenantDb!, gridQuery(req), format);
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.send(file.body);
});

router.get("/changes", async (req: Request, res: Response): Promise<void> => {
  const type = one(req.query.type);
  if (type && type !== "import" && !typeDef(type)) {
    res.status(400).json({ error: "unknown_type" });
    return;
  }
  res.json({
    rows: await recentChanges(rawDb, req.tenantId!, type, CHANGES_LIMIT),
    last_import: await lastImport(rawDb, req.tenantId!),
    types: [
      ...MASTER_DATA_TYPES.map((t) => ({ key: t.key as string, label: t.label })),
      { key: "import", label: "Imports" },
    ],
  });
});

export default router;
