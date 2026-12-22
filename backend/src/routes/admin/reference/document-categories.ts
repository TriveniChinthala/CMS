// Roadmap #12 — document security categories.
//
// A category is a security label: which users may read a document is decided
// in part by which category it is in (services/document.ts
// getCategoryScopeForUser -> canReadNormal, and the SQL mirror in
// services/documentVisibility.ts).
//
// Mounted under /api/admin/reference, which already applies requireTenantAdmin
// at the mount point — unlike the claims / controlled-vocabularies routers,
// there is no open-read split here. Listing the categories is itself
// information about the tenant's confidentiality model, and the two non-admin
// surfaces that need category NAMES (the document detail page and the editor's
// picker) get them from the document payload rather than by enumerating the
// table.
//
// Writes are deliberately narrow: create, rename, delete. There is no "move
// every document from category A to B" bulk action, because reclassifying
// material is a decision per document — see the DELETE handler.

import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

interface CategoryRow {
  id: number;
  tenant_id: number;
  name: string;
  created_at: string;
}

interface CategoryWithUsage extends CategoryRow {
  document_count: number;
  /** How many role assignments are scoped to this category. */
  scoped_role_count: number;
}

const SELECT_COLS = "id, tenant_id, name, created_at";

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.length === 0 || t.length > 120) return null;
  return t;
}

/* ------------------------------------------------------------------ */
/* GET /admin/reference/document-categories                           */
/* ------------------------------------------------------------------ */
router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<CategoryRow>(
    `SELECT ${SELECT_COLS} FROM document_categories ORDER BY name ASC`,
  );

  // Both counts matter to an admin before they touch a category: the document
  // count says whether it can be deleted at all, and the scoped-role count
  // says whether anyone's access depends on it. Computed per row rather than
  // as correlated subqueries because scope lives in a JSON string column, so
  // there is no join to make — see the scan below.
  const scopedCounts = await countScopedAssignments(req);

  const out: CategoryWithUsage[] = [];
  for (const r of rows) {
    const used = await req.tenantDb!.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM documents WHERE category_id = ?",
      [r.id],
    );
    out.push({
      ...r,
      document_count: Number(used?.c ?? 0),
      scoped_role_count: scopedCounts.get(r.id) ?? 0,
    });
  }
  res.json(out);
});

/**
 * Count role assignments scoped to each category.
 *
 * user_roles.scope_json is a TEXT column holding JSON, and the category ids
 * live inside an array in it, so this cannot be a GROUP BY — the rows are
 * scanned and parsed in JS, exactly as getCategoryScopeForUser does. That is
 * acceptable here and nowhere near a read path: this runs once, on an admin
 * screen, over one tenant's role assignments.
 */
async function countScopedAssignments(req: Request): Promise<Map<number, number>> {
  const rows = await req.tenantDb!.all<{ scope_json: string | null }>(
    "SELECT scope_json FROM user_roles",
  );
  const counts = new Map<number, number>();
  for (const r of rows) {
    if (!r.scope_json) continue;
    try {
      const parsed = JSON.parse(r.scope_json) as { category_ids?: unknown };
      if (!Array.isArray(parsed?.category_ids)) continue;
      for (const id of parsed.category_ids) {
        if (typeof id === "number") counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    } catch {
      /* malformed scope_json — same tolerance the scope reader has */
    }
  }
  return counts;
}

/* ------------------------------------------------------------------ */
/* POST /admin/reference/document-categories                          */
/* ------------------------------------------------------------------ */
router.post("/", async (req: Request, res: Response) => {
  const name = cleanName((req.body ?? {}).name);
  if (!name) { res.status(400).json({ error: "name_required" }); return; }

  // Case-insensitive duplicate check. The UNIQUE (tenant_id, name) index is
  // case-SENSITIVE, so "Pre-Launch" and "pre-launch" would both be storable —
  // two categories an admin would read as the same security rule.
  const conflict = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM document_categories WHERE LOWER(name) = LOWER(?)",
    [name],
  );
  if (conflict) { res.status(409).json({ error: "name_already_exists" }); return; }

  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO document_categories (name) VALUES (?)",
      [name],
    );
    const row = await req.tenantDb!.get<CategoryRow>(
      `SELECT ${SELECT_COLS} FROM document_categories WHERE id = ?`,
      [result.lastInsertRowid],
    );
    res.status(201).json({ ...row, document_count: 0, scoped_role_count: 0 });
  } catch (err) {
    // The unique index catches a concurrent insert that beat the check above.
    if ((err as { code?: string }).code === "23505") {
      res.status(409).json({ error: "name_already_exists" });
      return;
    }
    throw err;
  }
});

/* ------------------------------------------------------------------ */
/* PUT /admin/reference/document-categories/:id — rename              */
/* ------------------------------------------------------------------ */
router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<CategoryRow>(
    `SELECT ${SELECT_COLS} FROM document_categories WHERE id = ?`, [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const name = cleanName((req.body ?? {}).name);
  if (!name) { res.status(400).json({ error: "name_required" }); return; }

  if (name.toLowerCase() !== existing.name.toLowerCase()) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM document_categories WHERE LOWER(name) = LOWER(?) AND id != ?",
      [name, id],
    );
    if (conflict) { res.status(409).json({ error: "name_already_exists" }); return; }
  }

  // Renaming is always safe: the id is what security decisions reference, so
  // nobody's access changes. Only the label an admin reads does.
  await req.tenantDb!.run("UPDATE document_categories SET name = ? WHERE id = ?", [name, id]);
  const row = await req.tenantDb!.get<CategoryRow>(
    `SELECT ${SELECT_COLS} FROM document_categories WHERE id = ?`, [id],
  );
  res.json(row);
});

/* ------------------------------------------------------------------ */
/* DELETE /admin/reference/document-categories/:id                    */
/* ------------------------------------------------------------------ */
router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<CategoryRow>(
    `SELECT ${SELECT_COLS} FROM document_categories WHERE id = ?`, [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  // Refused while documents are in it. Migration 078's plain (non-cascading,
  // non-SET-NULL) FK would refuse this anyway; checking here turns a 500 from
  // a constraint violation into a 409 that says how many documents are in the
  // way. Deleting is not offered as "and move them all to uncategorised",
  // because that is a silent change to who can read each of them.
  const used = await req.tenantDb!.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM documents WHERE category_id = ?", [id],
  );
  if (Number(used?.c ?? 0) > 0) {
    res.status(409).json({
      error: "category_in_use",
      message: `Cannot delete: ${used!.c} document(s) are in this category. Reassign them first.`,
    });
    return;
  }

  // Also refused while any role assignment is still scoped to it. Deleting
  // would leave a dangling id in scope_json, and a dangling id is not inert:
  // getCategoryScopeForUser would still report the user as SCOPED (the key is
  // present) to a set that can never match, silently reducing them to seeing
  // nothing. Better to make the admin clear the scope deliberately.
  const scoped = await countScopedAssignments(req);
  const scopedCount = scoped.get(id) ?? 0;
  if (scopedCount > 0) {
    res.status(409).json({
      error: "category_scoped_to_roles",
      message: `Cannot delete: ${scopedCount} role assignment(s) are scoped to this category. Remove the scope first.`,
    });
    return;
  }

  await req.tenantDb!.run("DELETE FROM document_categories WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
