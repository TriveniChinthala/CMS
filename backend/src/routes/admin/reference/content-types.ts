// Step 27: admin CRUD for the standardized document-type taxonomy.
//
// Standard types (is_standard=1) are the platform-shipped baseline of
// industry-standard life-sciences content types. Tenant admins may:
//   - activate / deactivate any type
//   - reorder via display_order
//   - add custom types (is_standard=0) and edit / delete them freely
//   - edit the label and description of standard types
// They may NOT:
//   - edit type_code on standard types
//   - delete standard types (deactivate instead — protects historical FK references)

import { Router, type IRouter, type Request, type Response } from "express";
import { requireTenantAdmin } from "../../../middleware/requireTenantAdmin";
import {
  TaxonomyError,
  getTaxonomyTree,
  recomputePaths,
  updateTaxonomyNode,
} from "../../../services/contentTaxonomy";

const router: IRouter = Router();
router.use(requireTenantAdmin);

interface ContentTypeRow {
  id: number;
  tenant_id: number;
  type_code: string;
  type_label: string;
  description: string | null;
  category: string | null;
  content_type_flag: string | null;
  display_order: number;
  is_active: number;
  is_standard: number;
  created_at: string;
}

interface ContentTypeWithUsage extends ContentTypeRow {
  usage_count: number;
}

const SELECT_COLS =
  "id, tenant_id, type_code, type_label, description, category, content_type_flag, display_order, is_active, is_standard, created_at";

const CONTENT_TYPE_FLAGS = new Set(["promotional", "non_promotional"]);

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<ContentTypeWithUsage>(
    `SELECT ${SELECT_COLS},
            (SELECT COUNT(*) FROM documents d WHERE d.document_type_id = content_taxonomy.id) AS usage_count
       FROM content_taxonomy
       ORDER BY is_active DESC, display_order ASC, type_label ASC`,
  );
  res.json(rows);
});

interface ContentTypeBody {
  type_code?: unknown;
  type_label?: unknown;
  description?: unknown;
  category?: unknown;
  content_type_flag?: unknown;
  display_order?: unknown;
  is_active?: unknown;
}

function s(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

// content_type_flag is kept for the data that already has it, but it no longer decides anything: a document's
// content type is the one of its material type, and no list is narrowed by this flag (services/documentContentType.ts).
function validateContentTypeFlag(v: unknown): { ok: true; v: string | null } | { ok: false; error: string } {
  const flag = s(v);
  if (flag == null) return { ok: true, v: null };
  if (!CONTENT_TYPE_FLAGS.has(flag)) {
    return { ok: false, error: "content_type_flag must be promotional, non_promotional, or empty" };
  }
  return { ok: true, v: flag };
}

function validateCreateBody(body: ContentTypeBody): { ok: true; v: {
  type_code: string; type_label: string; description: string | null;
  category: string | null; content_type_flag: string | null; display_order: number; is_active: number;
}} | { ok: false; error: string } {
  const type_code = s(body.type_code);
  if (!type_code) return { ok: false, error: "type_code is required" };
  if (!/^[a-z0-9_]+$/.test(type_code)) {
    return { ok: false, error: "type_code must be lowercase alphanumeric + underscores" };
  }
  const type_label = s(body.type_label);
  if (!type_label) return { ok: false, error: "type_label is required" };
  const description = s(body.description);
  const category = s(body.category);
  const flag = validateContentTypeFlag(body.content_type_flag);
  if (!flag.ok) return flag;
  const display_order = Number.isFinite(Number(body.display_order))
    ? Math.max(0, Math.floor(Number(body.display_order)))
    : 999;
  const is_active = body.is_active === false || body.is_active === 0 ? 0 : 1;
  return { ok: true, v: { type_code, type_label, description, category, content_type_flag: flag.v, display_order, is_active } };
}

router.post("/", async (req: Request, res: Response) => {
  const parsed = validateCreateBody(req.body ?? {});
  if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
  const v = parsed.v;
  const conflict = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM content_taxonomy WHERE type_code = ?", [v.type_code],
  );
  if (conflict) { res.status(409).json({ error: "type_code already exists for this tenant" }); return; }
  // Tenant-added rows are always custom (is_standard=0). Standard types are
  // only seeded server-side; the admin UI cannot mint new standard rows.
  const result = await req.tenantDb!.run(
    `INSERT INTO content_taxonomy
        (type_code, type_label, description, category, content_type_flag, display_order, is_active, is_standard)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    [v.type_code, v.type_label, v.description, v.category, v.content_type_flag, v.display_order, v.is_active],
  );
  const row = await req.tenantDb!.get<ContentTypeRow>(
    `SELECT ${SELECT_COLS} FROM content_taxonomy WHERE id = ?`,
    [result.lastInsertRowid],
  );
  res.status(201).json(row);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ContentTypeRow>(
    `SELECT ${SELECT_COLS} FROM content_taxonomy WHERE id = ?`, [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as ContentTypeBody;
  const isStandard = existing.is_standard === 1;
  // Standard rows: type_code is immutable. Custom rows: can be edited but
  // still must remain unique within the tenant.
  let nextCode = existing.type_code;
  if (!isStandard) {
    const c = s(body.type_code);
    if (c && c !== existing.type_code) {
      if (!/^[a-z0-9_]+$/.test(c)) {
        res.status(400).json({ error: "type_code must be lowercase alphanumeric + underscores" }); return;
      }
      const conflict = await req.tenantDb!.get<{ id: number }>(
        "SELECT id FROM content_taxonomy WHERE type_code = ? AND id != ?", [c, id],
      );
      if (conflict) { res.status(409).json({ error: "type_code already exists for this tenant" }); return; }
      nextCode = c;
    }
  } else if (s(body.type_code) && s(body.type_code) !== existing.type_code) {
    res.status(400).json({ error: "type_code is immutable for standard types" }); return;
  }

  const label = s(body.type_label) ?? existing.type_label;
  const description = body.description === undefined ? existing.description : s(body.description);
  const category = body.category === undefined ? existing.category : s(body.category);
  let content_type_flag = existing.content_type_flag;
  if (body.content_type_flag !== undefined) {
    const flag = validateContentTypeFlag(body.content_type_flag);
    if (!flag.ok) { res.status(400).json({ error: flag.error }); return; }
    content_type_flag = flag.v;
  }
  const display_order = Number.isFinite(Number(body.display_order))
    ? Math.max(0, Math.floor(Number(body.display_order)))
    : existing.display_order;
  const is_active = body.is_active === undefined
    ? existing.is_active
    : (body.is_active === false || body.is_active === 0 ? 0 : 1);

  await req.tenantDb!.run(
    `UPDATE content_taxonomy
        SET type_code = ?, type_label = ?, description = ?, category = ?, content_type_flag = ?,
            display_order = ?, is_active = ?
      WHERE id = ?`,
    [nextCode, label, description, category, content_type_flag, display_order, is_active, id],
  );
  const row = await req.tenantDb!.get<ContentTypeRow>(
    `SELECT ${SELECT_COLS} FROM content_taxonomy WHERE id = ?`, [id],
  );
  res.json(row);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ContentTypeRow>(
    `SELECT ${SELECT_COLS} FROM content_taxonomy WHERE id = ?`, [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  if (existing.is_standard === 1) {
    res.status(409).json({
      error: "standard_type_protected",
      message: "Standard document types cannot be deleted. Deactivate them instead.",
    });
    return;
  }
  const used = await req.tenantDb!.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM documents WHERE document_type_id = ?", [id],
  );
  if ((used?.c ?? 0) > 0) {
    res.status(409).json({
      error: "content_type_in_use",
      message: `Cannot delete: ${used!.c} document(s) reference this type. Deactivate it instead.`,
    });
    return;
  }
  await req.tenantDb!.run("DELETE FROM content_taxonomy WHERE id = ?", [id]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// F9 — hierarchy and routing defaults
//
// A SEPARATE endpoint from PUT /:id above, deliberately. That handler owns the
// type's identity (code, label, category, promotional flag) and is where the
// standard-vs-custom rules live. This one owns the type's POSITION IN THE TREE
// and its workflow defaults, which have their own refusals (cycles,
// cross-category nesting, a workflow that does not exist) and which have to
// recompute descendant paths afterwards. Folding them together would have put
// two unrelated sets of validation behind one request.
// ---------------------------------------------------------------------------

router.get("/tree", async (req: Request, res: Response) => {
  res.json({
    tree: await getTaxonomyTree(req.tenantDb!, {
      activeOnly: req.query.active === "1" || req.query.active === "true",
      withCounts: true,
    }),
  });
});

router.patch("/:id/hierarchy", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const row = await updateTaxonomyNode(req.tenantDb!, req.tenantId!, id, {
      ...("parent_id" in body ? { parent_id: body.parent_id } : {}),
      ...("default_lifecycle_id" in body ? { default_lifecycle_id: body.default_lifecycle_id } : {}),
      ...("default_review_path" in body ? { default_review_path: body.default_review_path } : {}),
      ...("routing_rules" in body ? { routing_rules: body.routing_rules } : {}),
      ...("display_order" in body ? { display_order: body.display_order } : {}),
    });
    res.json({ content_type: row });
  } catch (e) {
    if (e instanceof TaxonomyError) {
      const status = e.code === "not_found" ? 404 : e.code === "cycle" ? 409 : 400;
      res.status(status).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

/**
 * Rebuild taxonomy_path / hierarchy_level for every root. A maintenance action
 * rather than something the UI needs: paths are maintained on every reparent, so
 * this exists for data that predates the feature or was changed directly in the
 * database.
 */
router.post("/rebuild-paths", async (req: Request, res: Response) => {
  const roots = await req.tenantDb!.all<{ id: number }>(
    `SELECT id FROM content_taxonomy WHERE parent_id IS NULL`,
  );
  for (const r of roots) await recomputePaths(req.tenantDb!, req.tenantId!, r.id);
  res.json({ rebuilt: roots.length });
});

export default router;
