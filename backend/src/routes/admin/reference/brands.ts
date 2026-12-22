import { Router, type IRouter, type Request, type Response } from "express";
import { requireTenantAdmin } from "../../../middleware/requireTenantAdmin";

const router: IRouter = Router();

// GET is open to any authenticated tenant user (PI Documents / claims forms).
// Mutations require Tenant Admin.
//
// A brand is the main record of the hierarchy (Brand → Molecule → Therapy Area): its molecule is required on create and
// on update, and the therapy area is the molecule's. A tenant with the product master on (platform admin) can give each
// product its own molecule and therapy area as well; the brand keeps its own. A brand stored without a molecule (made
// while the form did not ask for one) is given one the next time it is saved.
router.post("/", requireTenantAdmin);
router.put("/:id", requireTenantAdmin);
router.delete("/:id", requireTenantAdmin);

interface BrandRow {
  id: number;
  tenant_id: number;
  name: string;
  status: string;
  launch_year: number | null;
  registered_countries: string;
  molecule_id: number | null;
  molecule_name: string | null;
  created_at: string;
}

function parse(row: BrandRow) {
  return {
    ...row,
    registered_countries: safeJsonParse<string[]>(row.registered_countries, []),
  };
}

function safeJsonParse<T>(s: string | null | undefined, fallback: T): T {
  try {
    return JSON.parse(s ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

const SELECT =
  `SELECT b.id, b.tenant_id, b.name, b.status, b.launch_year, b.registered_countries,
          b.molecule_id,
          (SELECT m.inn_name FROM molecules m WHERE m.id = b.molecule_id) AS molecule_name,
          b.created_at
     FROM brands b`;

/** The molecule a client sent when it is a molecule of this tenant; null for anything else (absent, blank, unknown). */
async function validMoleculeId(req: Request, value: unknown): Promise<number | null> {
  if (value === undefined || value === null || value === "") return null;
  const moleculeId = Number(value);
  if (!Number.isInteger(moleculeId) || moleculeId <= 0) return null;
  const molecule = await req.tenantDb!.get<{ id: number }>("SELECT id FROM molecules WHERE id = ?", [moleculeId]);
  return molecule ? moleculeId : null;
}

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<BrandRow>(`${SELECT} ORDER BY b.name`);
  res.json(rows.map(parse));
});

router.post("/", async (req: Request, res: Response) => {
  const { name, molecule_id, status = "active", launch_year, registered_countries = [] } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  const moleculeId = await validMoleculeId(req, molecule_id);
  if (moleculeId == null) {
    res.status(400).json({ error: "valid molecule_id is required" });
    return;
  }
  const result = await req.tenantDb!.run(
    "INSERT INTO brands (name, molecule_id, status, launch_year, registered_countries) VALUES (?, ?, ?, ?, ?)",
    [name.trim(), moleculeId, status || "active", launch_year ?? null, JSON.stringify(registered_countries)],
  );
  const row = await req.tenantDb!.get<BrandRow>(`${SELECT} WHERE b.id = ?`, [result.lastInsertRowid]);
  res.status(201).json(parse(row!));
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE b.id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, molecule_id, status = "active", launch_year, registered_countries = [] } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  const moleculeId = await validMoleculeId(req, molecule_id);
  if (moleculeId == null) {
    res.status(400).json({ error: "valid molecule_id is required" });
    return;
  }
  await req.tenantDb!.run(
    "UPDATE brands SET name = ?, molecule_id = ?, status = ?, launch_year = ?, registered_countries = ? WHERE id = ?",
    [name.trim(), moleculeId, status || "active", launch_year ?? null, JSON.stringify(registered_countries), id],
  );
  const row = await req.tenantDb!.get<BrandRow>(`${SELECT} WHERE b.id = ?`, [id]);
  res.json(parse(row!));
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE b.id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  try {
    await req.tenantDb!.run("DELETE FROM brands WHERE id = ?", [id]);
    res.json({ ok: true });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23503") {
      res.status(409).json({ error: "Cannot delete brand with linked records. Remove linked PI documents first." });
    } else {
      throw err;
    }
  }
});

export default router;
