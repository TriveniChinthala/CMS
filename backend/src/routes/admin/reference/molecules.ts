import { Router, type IRouter, type Request, type Response } from "express";
import { requireTenantAdmin } from "../../../middleware/requireTenantAdmin";

const router: IRouter = Router();

// GET is open to any authenticated tenant user (claims-new needs the list to
// pair a claim's molecule with its brand). Mutations require Tenant Admin.
router.post("/", requireTenantAdmin);
router.put("/:id", requireTenantAdmin);
router.delete("/:id", requireTenantAdmin);

interface MoleculeRow {
  id: number;
  tenant_id: number;
  inn_name: string;
  atc_code: string | null;
  therapy_area_id: number | null;
  therapy_area_name: string | null;
  status: string;
  therapeutic_class: string | null;
  route_of_administration: string | null;
  strengths: string;
  is_combination: number;
  parent_molecule_ids: string;
  created_at: string;
}

function safeJsonParse<T>(s: string | null | undefined, fallback: T): T {
  try { return JSON.parse(s ?? "null") ?? fallback; } catch { return fallback; }
}

function normalizeOptionalId(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parse(row: MoleculeRow) {
  return {
    ...row,
    strengths: safeJsonParse<string[]>(row.strengths, []),
    parent_molecule_ids: safeJsonParse<number[]>(row.parent_molecule_ids, []),
    is_combination: Boolean(row.is_combination),
  };
}

const SELECT =
  `SELECT m.id, m.tenant_id, m.inn_name, m.atc_code, m.therapy_area_id,
          (SELECT ta.name FROM therapy_areas ta WHERE ta.id = m.therapy_area_id) AS therapy_area_name,
          m.status, m.therapeutic_class, m.route_of_administration, m.strengths, m.is_combination,
          m.parent_molecule_ids, m.created_at
     FROM molecules m`;

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<MoleculeRow>(`${SELECT} ORDER BY inn_name`);
  res.json(rows.map(parse));
});

router.post("/", async (req: Request, res: Response) => {
  const {
    inn_name, atc_code, therapy_area_id, status = "active", therapeutic_class, route_of_administration,
    strengths = [], is_combination = false, parent_molecule_ids = [],
  } = req.body ?? {};
  const normalizedTherapyAreaId = normalizeOptionalId(therapy_area_id);
  if (!inn_name || typeof inn_name !== "string" || !inn_name.trim()) {
    res.status(400).json({ error: "inn_name is required" }); return;
  }
  if (therapy_area_id != null && normalizedTherapyAreaId == null) {
    res.status(400).json({ error: "invalid_therapy_area_id" }); return;
  }
  if (normalizedTherapyAreaId != null) {
    const therapyArea = await req.tenantDb!.get<{ id: number; status: string }>("SELECT id, status FROM therapy_areas WHERE id = ?", [normalizedTherapyAreaId]);
    if (!therapyArea) { res.status(400).json({ error: "invalid_therapy_area_id" }); return; }
    // An inactive therapy area is kept for history but cannot be given to a new molecule.
    if (therapyArea.status !== "active") { res.status(400).json({ error: "inactive_therapy_area", message: "This therapy area is inactive. Select an active therapy area." }); return; }
  }
  const result = await req.tenantDb!.run(
    "INSERT INTO molecules (inn_name, atc_code, therapy_area_id, status, therapeutic_class, route_of_administration, strengths, is_combination, parent_molecule_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      inn_name.trim(), atc_code ?? null, normalizedTherapyAreaId, status === "inactive" ? "inactive" : "active", therapeutic_class ?? null,
      route_of_administration ?? null, JSON.stringify(strengths),
      is_combination ? 1 : 0, JSON.stringify(parent_molecule_ids),
    ],
  );
  const row = await req.tenantDb!.get<MoleculeRow>(`${SELECT} WHERE m.id = ?`, [result.lastInsertRowid]);
  res.status(201).json(parse(row!));
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; therapy_area_id: number | null }>(`${SELECT} WHERE m.id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const {
    inn_name, atc_code, therapy_area_id, status = "active", therapeutic_class, route_of_administration,
    strengths = [], is_combination = false, parent_molecule_ids = [],
  } = req.body ?? {};
  const normalizedTherapyAreaId = normalizeOptionalId(therapy_area_id);
  if (!inn_name || typeof inn_name !== "string" || !inn_name.trim()) {
    res.status(400).json({ error: "inn_name is required" }); return;
  }
  if (therapy_area_id != null && normalizedTherapyAreaId == null) {
    res.status(400).json({ error: "invalid_therapy_area_id" }); return;
  }
  if (normalizedTherapyAreaId != null) {
    const therapyArea = await req.tenantDb!.get<{ id: number; status: string }>("SELECT id, status FROM therapy_areas WHERE id = ?", [normalizedTherapyAreaId]);
    if (!therapyArea) { res.status(400).json({ error: "invalid_therapy_area_id" }); return; }
    // The therapy area the molecule already has stays acceptable after it was deactivated; a new one must be active.
    if (therapyArea.status !== "active" && Number(existing.therapy_area_id) !== normalizedTherapyAreaId) {
      res.status(400).json({ error: "inactive_therapy_area", message: "This therapy area is inactive. Select an active therapy area." }); return;
    }
  }
  await req.tenantDb!.run(
    "UPDATE molecules SET inn_name = ?, atc_code = ?, therapy_area_id = ?, status = ?, therapeutic_class = ?, route_of_administration = ?, strengths = ?, is_combination = ?, parent_molecule_ids = ? WHERE id = ?",
    [
      inn_name.trim(), atc_code ?? null, normalizedTherapyAreaId, status === "inactive" ? "inactive" : "active", therapeutic_class ?? null,
      route_of_administration ?? null, JSON.stringify(strengths),
      is_combination ? 1 : 0, JSON.stringify(parent_molecule_ids), id,
    ],
  );
  const row = await req.tenantDb!.get<MoleculeRow>(`${SELECT} WHERE m.id = ?`, [id]);
  res.json(parse(row!));
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE m.id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  await req.tenantDb!.run("DELETE FROM molecules WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
