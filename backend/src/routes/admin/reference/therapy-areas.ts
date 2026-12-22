import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

interface TherapyAreaRow {
  id: number;
  tenant_id: number;
  name: string;
  parent_id: number | null;
  status: string;
  created_at: string;
}

const SELECT = "SELECT id, tenant_id, name, parent_id, status, created_at FROM therapy_areas";
const DELETE_BLOCKED_MESSAGE = "Cannot delete this Therapy Area because it is used by molecules or child therapy areas.";

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<TherapyAreaRow>(`${SELECT} ORDER BY name`);
  res.json(rows);
});

router.post("/", async (req: Request, res: Response) => {
  const { name, parent_id, status = "active" } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (parent_id != null) {
    const parent = await req.tenantDb!.get<{ id: number; status: string }>("SELECT id, status FROM therapy_areas WHERE id = ?", [parent_id]);
    // An inactive therapy area cannot be the parent of a new one.
    if (parent && parent.status !== "active") { res.status(400).json({ error: "inactive_parent", message: "The parent therapy area is inactive. Select an active parent." }); return; }
  }
  const result = await req.tenantDb!.run(
    "INSERT INTO therapy_areas (name, parent_id, status) VALUES (?, ?, ?)",
    [name.trim(), parent_id ?? null, status === "inactive" ? "inactive" : "active"],
  );
  const row = await req.tenantDb!.get<TherapyAreaRow>(`${SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json(row);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; parent_id: number | null }>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, parent_id, status = "active" } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (parent_id != null && Number(parent_id) !== Number(existing.parent_id)) {
    const parent = await req.tenantDb!.get<{ id: number; status: string }>("SELECT id, status FROM therapy_areas WHERE id = ?", [parent_id]);
    // The parent it already has stays acceptable after it was deactivated; a new one must be active.
    if (parent && parent.status !== "active") { res.status(400).json({ error: "inactive_parent", message: "The parent therapy area is inactive. Select an active parent." }); return; }
  }
  await req.tenantDb!.run(
    "UPDATE therapy_areas SET name = ?, parent_id = ?, status = ? WHERE id = ?",
    [name.trim(), parent_id ?? null, status === "inactive" ? "inactive" : "active", id],
  );
  const row = await req.tenantDb!.get<TherapyAreaRow>(`${SELECT} WHERE id = ?`, [id]);
  res.json(row);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const child = await req.tenantDb!.get<{ id: number }>("SELECT id FROM therapy_areas WHERE parent_id = ? LIMIT 1", [id]);
  const molecule = await req.tenantDb!.get<{ id: number }>("SELECT id FROM molecules WHERE therapy_area_id = ? LIMIT 1", [id]);
  if (child || molecule) {
    res.status(409).json({
      error: DELETE_BLOCKED_MESSAGE,
    });
    return;
  }

  try {
    await req.tenantDb!.run("DELETE FROM therapy_areas WHERE id = ?", [id]);
  } catch (err) {
    const message = (err as Error).message ?? "";
    if (/foreign key|constraint/i.test(message)) {
      res.status(409).json({ error: DELETE_BLOCKED_MESSAGE });
      return;
    }
    throw err;
  }
  res.json({ ok: true });
});

export default router;
