import { Router, type IRouter, type Request, type Response } from "express";

// ---------------------------------------------------------------------------
// Indications reference list (Roadmap #25 — Advanced Claims Library).
//
// Read-only on purpose. `indications` rows are master data seeded per tenant
// (001_baseline.sql, UNIQUE (tenant_id, molecule_id, code)); this router exists
// only so the claim detail page can populate its indication picker. Creating
// or editing an indication is master-data administration and belongs with the
// rest of that surface, not behind the claims UI — adding write routes here
// would quietly create a second, ungoverned entry point for it.
//
// Mounted as an OPEN-READ surface next to brands / molecules / pi-documents
// (see admin/index.ts) rather than under the tenant-admin-gated /reference
// router, because the Claims Library itself is readable by any authenticated
// tenant user: a Medical Reviewer who can open a claim must be able to see
// which indication it names without also being a Tenant Admin.
// ---------------------------------------------------------------------------

const router: IRouter = Router();

interface IndicationRow {
  id: number;
  molecule_id: number;
  code: string;
  label: string;
  display_order: number | null;
  is_active: number;
  molecule_name: string | null;
}

/**
 * GET /api/admin/reference/indications
 *   ?molecule_id=<id>  restrict to one molecule (what the claim picker uses —
 *                      a claim's indication must belong to the claim's own
 *                      molecule, so the picker never offers the others).
 *   ?include_inactive=1  include is_active = 0 rows. Off by default: an
 *                      inactive indication must not be newly selectable, but
 *                      an existing claim may still legitimately reference one,
 *                      and the detail page needs to be able to display it.
 */
router.get("/", async (req: Request, res: Response) => {
  const where: string[] = [];
  const params: unknown[] = [];

  const moleculeId = Number(req.query.molecule_id);
  if (Number.isFinite(moleculeId)) {
    where.push("i.molecule_id = ?");
    params.push(moleculeId);
  }
  const includeInactive = req.query.include_inactive === "1" || req.query.include_inactive === "true";
  if (!includeInactive) where.push("i.is_active = 1");

  const rows = await req.tenantDb!.all<IndicationRow>(
    `SELECT i.id, i.molecule_id, i.code, i.label, i.display_order, i.is_active,
            (SELECT inn_name FROM molecules m WHERE m.id = i.molecule_id) AS molecule_name
       FROM indications i
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY i.display_order NULLS LAST, i.label`,
    params,
  );
  res.json(rows);
});

export default router;
