// Step 27: public (any authenticated user) read endpoint for the standardized
// document-type taxonomy. Used by:
//   - the new-document wizard picker
//   - the documents list column / filter
//   - the document detail "Content Type" row
//
// Mutations live in routes/admin/reference/content-types.ts and are gated to
// tenant admins.

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { getTaxonomyTree } from "../services/contentTaxonomy";

const router: IRouter = Router();
router.use(requireUser);

/**
 * F9 — the taxonomy as a tree. Mounted before "/" is irrelevant (both are GETs
 * on distinct paths) but it is placed first to match how this file's sibling
 * routers order their literal segments.
 *
 * The top level is the real `category` column rather than synthetic rows; see
 * services/contentTaxonomy.ts and migration 104 for why no grouping rows were
 * created in a table whose ids documents point at.
 *
 * Deliberately NOT content-type-scope filtered, unlike the flat list below: the
 * tree is a structural view (used by the admin screen and by the picker's
 * hierarchy labels), and hiding a branch would make the paths it renders wrong.
 * The flat list — the one every picker actually selects from — keeps its scope
 * filter, so this cannot be used to CREATE a document with a type the caller
 * may not use.
 */
router.get("/tree", async (req: Request, res: Response) => {
  const onlyActive = req.query.active === "1" || req.query.active === "true";
  const withCounts = req.query.counts === "1" || req.query.counts === "true";
  res.json({ tree: await getTaxonomyTree(req.tenantDb!, { activeOnly: onlyActive, withCounts }) });
});

router.get("/", async (req: Request, res: Response) => {
  const onlyActive = req.query.active === "1" || req.query.active === "true";

  const where: string[] = [];
  const params: unknown[] = [];
  if (onlyActive) where.push("is_active = 1");
  // CMS-210: when creating a document, only offer Document Types an admin has
  // explicitly linked to the selected Content Type (object_type).
  if (req.query.object_type_id !== undefined) {
    const objectTypeId = Number(req.query.object_type_id);
    if (!Number.isFinite(objectTypeId)) {
      res.status(400).json({ error: "invalid object_type_id" }); return;
    }
    where.push("id IN (SELECT document_type_id FROM object_type_document_types WHERE object_type_id = ?)");
    params.push(objectTypeId);
  }
  // No filtering by the document type's own flag, for anyone: it is a label inside a material type, and the content
  // type of a document is the one of its material type (services/documentContentType.ts). Who may read a document is
  // decided by documents.content_type, not by the label list.

  const rows = await req.tenantDb!.all<{
    id: number; type_code: string; type_label: string; description: string | null;
    category: string | null; display_order: number; is_active: number; is_standard: number;
    content_type_flag: string | null;
    parent_id: number | null; hierarchy_level: number; taxonomy_path: string | null;
  }>(
    // F9 — the hierarchy columns are added to the EXISTING flat projection
    // rather than the pickers being rewritten as cascading selects. The picker
    // component in this codebase cannot reasonably support cascading selection
    // without a rewrite, and `taxonomy_path` gives every existing picker the
    // hierarchy as a label for free. The tree view lives on the admin screen,
    // which is where the structure is actually managed.
    `SELECT id, type_code, type_label, description, category, display_order, is_active, is_standard,
            content_type_flag, parent_id, hierarchy_level, taxonomy_path
       FROM content_taxonomy
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY display_order ASC, type_label ASC`,
    params,
  );
  res.json(rows);
});

export default router;
