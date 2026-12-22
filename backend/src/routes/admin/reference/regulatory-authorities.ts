import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

interface RegAuthRow {
  id: number;
  tenant_id: number;
  name: string;
  country_code: string | null;
  framework: string | null;
  region: string | null;
  created_at: string;
}

const SELECT =
  "SELECT id, tenant_id, name, country_code, framework, region, created_at FROM regulatory_authorities";

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<RegAuthRow>(`${SELECT} ORDER BY name`);
  res.json(rows);
});

router.post("/", async (req: Request, res: Response) => {
  const { name, country_code, framework, region } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  const result = await req.tenantDb!.run(
    "INSERT INTO regulatory_authorities (name, country_code, framework, region) VALUES (?, ?, ?, ?)",
    [name.trim(), country_code ?? null, framework ?? null, region ?? null],
  );
  const row = await req.tenantDb!.get<RegAuthRow>(`${SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json(row);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, country_code, framework, region } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  await req.tenantDb!.run(
    "UPDATE regulatory_authorities SET name = ?, country_code = ?, framework = ?, region = ? WHERE id = ?",
    [name.trim(), country_code ?? null, framework ?? null, region ?? null, id],
  );
  const row = await req.tenantDb!.get<RegAuthRow>(`${SELECT} WHERE id = ?`, [id]);
  res.json(row);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  await req.tenantDb!.run("DELETE FROM regulatory_authorities WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
