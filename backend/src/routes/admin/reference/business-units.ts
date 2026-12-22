import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

interface BusinessUnitRow {
  id: number;
  tenant_id: number;
  name: string;
  slug: string;
  status: string;
  created_at: string;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const SELECT = "SELECT id, tenant_id, name, slug, status, created_at FROM business_units";

async function withCounts(req: Request, bu: BusinessUnitRow) {
  const divisionCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM divisions WHERE business_unit_id = ?",
    [bu.id],
  ))?.n ?? 0;
  return { ...bu, division_count: divisionCount };
}

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<BusinessUnitRow>(`${SELECT} ORDER BY name`);
  res.json(await Promise.all(rows.map((bu) => withCounts(req, bu))));
});

router.post("/", async (req: Request, res: Response) => {
  const { name, status = "active" } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  const trimmed = name.trim();
  const slug = slugify(trimmed);
  if (!slug) {
    res.status(400).json({ error: "name produces an invalid slug" });
    return;
  }
  const exists = await req.tenantDb!.get<{ id: number }>(
    `${SELECT} WHERE LOWER(name) = LOWER(?)`,
    [trimmed],
  );
  if (exists) {
    res.status(409).json({ error: "A business unit with that name already exists" });
    return;
  }
  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO business_units (name, slug, status) VALUES (?, ?, ?)",
      [trimmed, slug, status === "inactive" ? "inactive" : "active"],
    );
    const row = (await req.tenantDb!.get<BusinessUnitRow>(`${SELECT} WHERE id = ?`, [result.lastInsertRowid]))!;
    res.status(201).json({ ...row, division_count: 0 });
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A business unit with that name or slug already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<BusinessUnitRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, status } = req.body ?? {};
  const newName = (typeof name === "string" && name.trim()) ? name.trim() : existing.name;
  const newStatus = status === "active" || status === "inactive" ? status : existing.status;
  const newSlug = newName !== existing.name ? slugify(newName) : existing.slug;

  if (newName !== existing.name) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${SELECT} WHERE LOWER(name) = LOWER(?) AND id != ?`,
      [newName, id],
    );
    if (conflict) {
      res.status(409).json({ error: "A business unit with that name already exists" });
      return;
    }
  }

  try {
    await req.tenantDb!.run(
      "UPDATE business_units SET name = ?, slug = ?, status = ? WHERE id = ?",
      [newName, newSlug, newStatus, id],
    );
    const row = (await req.tenantDb!.get<BusinessUnitRow>(`${SELECT} WHERE id = ?`, [id]))!;
    res.json(await withCounts(req, row));
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A business unit with that name already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<BusinessUnitRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const divisionCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM divisions WHERE business_unit_id = ?", [id],
  ))?.n ?? 0;
  if (divisionCount > 0) {
    res.status(409).json({
      error: `Cannot delete: ${divisionCount} division(s) belong to this business unit — reassign them first`,
      division_count: divisionCount,
    });
    return;
  }

  await req.tenantDb!.run("DELETE FROM business_units WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
