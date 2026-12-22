import { isFormulaLike, neutraliseCsvFormula } from "../../lib/csvSafe.js";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import * as XLSX from "xlsx";
import multer from "multer";
import { db as rawDb } from "../../db/pg/index";
import {
  ENTITY_REGISTRY,
  getEntity,
  getColumnSpecs,
  buildTemplateWorkbook,
  validateMasterData,
  importMasterData,
  type EntityConfig,
} from "../../services/masterData";
import {
  USERS_ENTITY,
  getUserColumnSpecs,
  buildUsersTemplate,
  validateUsersUpload,
  importUsersUpload,
} from "../../services/masterDataUsers";
import {
  CATALOG_COMBINED_LABEL,
  CATALOG_COMBINED_SLUG,
  CATALOG_ORDER,
  CATALOG_SHEETS,
  buildCatalogWorkbook,
  catalogSheetsFor,
  type CatalogSheetKey,
  importCatalog,
  resolveCatalogSelection,
  validateCatalog,
} from "../../services/masterDataCatalog";
import { MASTER_DATA_MENU } from "../../services/masterDataMenu";
import { PRODUCTS_DISABLED_MESSAGE, isProductsEnabled } from "../../services/productsFeature";
import masterDataHubRouter from "./master-data-hub";

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } }); // 10 MB
const TENANT_ADMIN_SLUG = "tenant-admin";

const ALLOWED_UPLOAD_EXT = /\.(xlsx|csv)$/i;

const router: IRouter = Router();

// Tenant Admin guard — same pattern as routes/admin/solution-template.ts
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
    res.status(403).json({ error: "Tenant Admin role required to manage master data." });
    return;
  }
  next();
});

// The Master Data hub's read-only views (inventory, quality, tree, products grid, recent changes). Mounted before the
// /:entity routes below, behind the same Tenant Admin guard.
router.use(masterDataHubRouter);

function resolveEntity(req: Request, res: Response): EntityConfig | null {
  const entity = getEntity(String(req.params.entity ?? ""));
  if (!entity) {
    res.status(404).json({ error: "unknown_entity" });
    return null;
  }
  return entity;
}

function requireUploadFile(req: Request, res: Response): Buffer | null {
  if (!req.file) {
    res.status(400).json({ error: "file_required" });
    return null;
  }
  if (!ALLOWED_UPLOAD_EXT.test(req.file.originalname ?? "")) {
    res.status(400).json({ error: "unsupported_file_type", detail: "Upload a .xlsx or .csv file." });
    return null;
  }
  return req.file.buffer;
}

type ColumnJson = {
  column: string;
  header: string;
  required: boolean;
  isNaturalKey: boolean;
  fk: { refTable: string; refColumn: string } | null;
  jsonArray: boolean;
  allowedValues: string[] | null;
};

const specToJson = (c: ReturnType<typeof getUserColumnSpecs>[number]): ColumnJson => ({
  column: c.column,
  header: c.header,
  required: c.required,
  isNaturalKey: c.isNaturalKey,
  fk: c.fk ?? null,
  jsonArray: c.jsonArray,
  allowedValues: c.allowedValues ? [...c.allowedValues] : null,
});

/**
 * Column preview for the catalog entities. Their sheets are curated rather
 * than schema-derived (SKU codes are generated, division brands live in a join
 * table), so the shape is built from the sheet spec instead of `PRAGMA`.
 */
function catalogColumns(sheetKeys: readonly string[]): ColumnJson[] {
  return CATALOG_SHEETS.filter((s) => sheetKeys.includes(s.key)).flatMap((s) =>
    s.columns.map((c) => ({
      column: c.key,
      header: sheetKeys.length > 1 ? `${s.sheetName} · ${c.header}` : c.header,
      required: Boolean(c.required || c.requiredForNew),
      isNaturalKey: false,
      fk: null,
      jsonArray: c.kind === "reflist" || c.kind === "csv",
      allowedValues: c.enumValues ? [...c.enumValues] : null,
    })),
  );
}

// GET /api/admin/master-data/entities
router.get("/entities", async (req: Request, res: Response) => {
  const labels = new Map<string, { label: string; note: string | null; columns: ColumnJson[] }>();
  // The Products sheet exists only while the tenant's product master is on (services/productsFeature.ts).
  const productsOn = await isProductsEnabled(rawDb, req.tenantId!);
  const bundle = catalogSheetsFor(CATALOG_ORDER, productsOn) ?? [];
  const bundleSheets = CATALOG_SHEETS.filter((s) => bundle.includes(s.key));

  for (const e of ENTITY_REGISTRY) {
    if (resolveCatalogSelection(e.slug)) continue; // catalog entities use the sheet spec
    labels.set(e.slug, {
      label: e.label,
      note: e.uiNote ?? null,
      columns: (await getColumnSpecs(rawDb, e)).map(specToJson),
    });
  }
  for (const s of bundleSheets) {
    labels.set(s.key, {
      label: s.label,
      note: s.description,
      columns: catalogColumns([s.key]),
    });
  }
  labels.set(CATALOG_COMBINED_SLUG, {
    label: productsOn ? CATALOG_COMBINED_LABEL : CATALOG_COMBINED_LABEL.replace(String(CATALOG_ORDER.length), String(bundle.length)),
    note: `One workbook, ${bundle.length} sheets, imported in dependency order: ${bundleSheets.map((s) => s.sheetName).join(" → ")}.`,
    columns: catalogColumns(bundle),
  });
  labels.set(USERS_ENTITY.slug, {
    label: USERS_ENTITY.label,
    note: USERS_ENTITY.uiNote,
    columns: getUserColumnSpecs().map(specToJson),
  });

  const groups = MASTER_DATA_MENU.map((g) => ({
    id: g.id,
    label: g.label,
    description: g.description,
    entries: g.entries.flatMap((e) => {
      const base = labels.get(e.slug);
      if (!base) return [];
      return [{
        slug: e.slug,
        label: base.label,
        note: base.note,
        columns: base.columns,
        step: e.step,
        summary: e.summary,
        tooltip: e.tooltip,
        requires: e.requires,
        recommended: e.recommended ?? false,
        multiSheet: e.slug === CATALOG_COMBINED_SLUG,
      }];
    }),
  })).filter((g) => g.entries.length > 0);

  res.json({ groups, entities: groups.flatMap((g) => g.entries) });
});

/**
 * The catalog sheets a slug means for this tenant: the bundle without the Products sheet, and no "products" entity at all,
 * while the product master is off (then 404 products_disabled is sent and undefined returned). Null = not a catalog slug.
 */
async function tenantCatalogSheets(req: Request, res: Response, slug: string): Promise<readonly CatalogSheetKey[] | null | undefined> {
  const keys = resolveCatalogSelection(slug);
  if (!keys) return null;
  const productsOn = await isProductsEnabled(rawDb, req.tenantId!);
  const kept = catalogSheetsFor(keys, productsOn);
  if (!kept) {
    res.status(404).json({ error: "products_disabled", detail: PRODUCTS_DISABLED_MESSAGE });
    return undefined;
  }
  return kept;
}

// GET /api/admin/master-data/:entity/template?format=xlsx|csv&include_data=0|1
// Blank template by default (example row only). include_data=1 fills current
// tenant rows so Excel column filters can narrow the snapshot. Dropdowns and
// Reference Lists are always populated. CSV is the data sheet only.
router.get("/:entity/template", async (req: Request, res: Response) => {
  const slug = String(req.params.entity ?? "");
  const format = String(req.query.format ?? "xlsx").toLowerCase();
  const includeData =
    req.query.include_data === "1" || String(req.query.include_data).toLowerCase() === "true";
  if (format !== "xlsx" && format !== "csv") {
    res.status(400).json({ error: "unsupported_format", detail: "format must be xlsx or csv" });
    return;
  }
  const catalogSheets = await tenantCatalogSheets(req, res, slug);
  if (catalogSheets === undefined) return;
  if (catalogSheets && catalogSheets.length > 1 && format === "csv") {
    res.status(400).json({
      error: "unsupported_format",
      detail: `"${CATALOG_COMBINED_LABEL}" is a multi-sheet workbook — download it as .xlsx, or pick a single entity for CSV.`,
    });
    return;
  }
  const opts = { includeData };
  let buf: Buffer;
  if (catalogSheets) {
    buf = await buildCatalogWorkbook(rawDb, req.tenantId!, catalogSheets, opts);
  } else if (slug === USERS_ENTITY.slug) {
    buf = await buildUsersTemplate(rawDb, req.tenantId!, opts);
  } else {
    const entity = resolveEntity(req, res);
    if (!entity) return;
    buf = await buildTemplateWorkbook(rawDb, entity, req.tenantId!, opts);
  }
  const kind = includeData ? "data" : "template";
  if (format === "csv") {
    const wb = XLSX.read(buf, { type: "buffer" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    // Tenant-entered names/codes go out as CSV: neutralise formula-like text
    // cells (lib/csvSafe.ts). The importer strips the prefix again
    // (restoreCsvFormulaPrefix), so export -> edit -> import round-trips.
    for (const [addr, cell] of Object.entries(sheet)) {
      if (addr.startsWith("!") || !cell || typeof cell !== "object") continue;
      const c = cell as XLSX.CellObject;
      if (c.t === "s" && typeof c.v === "string" && isFormulaLike(c.v)) {
        c.v = neutraliseCsvFormula(c.v);
        c.w = c.v;
      }
    }
    const csv = XLSX.utils.sheet_to_csv(sheet);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${slug}-${kind}.csv"`);
    res.send(csv);
    return;
  }
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  res.setHeader("Content-Disposition", `attachment; filename="${slug}-${kind}.xlsx"`);
  res.send(buf);
});

// POST /api/admin/master-data/:entity/validate (multipart, no writes)
// The catalog engine dry-runs the real import and rolls it back, so its report
// accounts for generated codes and cross-sheet references.
router.post("/:entity/validate", upload.single("file"), async (req: Request, res: Response) => {
  const slug = String(req.params.entity ?? "");
  const catalogSheets = await tenantCatalogSheets(req, res, slug);
  if (catalogSheets === undefined) return;
  const isUsers = slug === USERS_ENTITY.slug;
  const entity = catalogSheets || isUsers ? null : resolveEntity(req, res);
  if (!catalogSheets && !isUsers && !entity) return;
  const buf = requireUploadFile(req, res);
  if (!buf) return;
  try {
    if (catalogSheets) {
      res.json(await validateCatalog(req.tenantId!, slug, catalogSheets, buf));
      return;
    }
    res.json(
      isUsers
        ? await validateUsersUpload(rawDb, req.tenantId!, buf)
        : await validateMasterData(rawDb, req.tenantId!, entity!, buf),
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "validate_failed";
    req.log?.error({ err }, "master_data_validate_failed");
    res.status(400).json({ error: "validate_failed", detail: msg });
  }
});

// POST /api/admin/master-data/:entity/import (multipart, all-or-nothing tx)
router.post("/:entity/import", upload.single("file"), async (req: Request, res: Response) => {
  const slug = String(req.params.entity ?? "");
  const catalogSheets = await tenantCatalogSheets(req, res, slug);
  if (catalogSheets === undefined) return;
  const isUsers = slug === USERS_ENTITY.slug;
  const entity = catalogSheets || isUsers ? null : resolveEntity(req, res);
  if (!catalogSheets && !isUsers && !entity) return;
  const buf = requireUploadFile(req, res);
  if (!buf) return;
  try {
    let result;
    if (catalogSheets) {
      result = await importCatalog(req.tenantId!, slug, catalogSheets, buf);
    } else if (isUsers) {
      result = await importUsersUpload(rawDb, req.tenantId!, buf, { actorId: req.session?.userId ?? null });
    } else {
      result = await importMasterData(rawDb, req.tenantId!, entity!, buf);
    }
    if ("report" in result) {
      res.status(422).json({ error: "blocking_errors", report: result.report });
      return;
    }
    res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "import_failed";
    req.log?.error({ err }, "master_data_import_failed");
    res.status(400).json({ error: "import_failed", detail: msg });
  }
});

export default router;
