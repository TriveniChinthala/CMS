import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

interface MethodRow {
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

const SELECT = "SELECT id, tenant_id, name, slug, status, created_at FROM methods_of_delivery";

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<MethodRow>(`${SELECT} ORDER BY name`);
  const withUsage = await Promise.all(rows.map(async (m) => {
    const docCount = (await req.tenantDb!.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM document_methods_of_delivery WHERE method_id = ?",
      [m.id],
    ))?.n ?? 0;
    return { ...m, usage: docCount, doc_count: docCount };
  }));
  res.json(withUsage);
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
    res.status(409).json({ error: "A method with that name already exists" });
    return;
  }
  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO methods_of_delivery (name, slug, status) VALUES (?, ?, ?)",
      [trimmed, slug, status === "inactive" ? "inactive" : "active"],
    );
    const row = await req.tenantDb!.get<MethodRow>(`${SELECT} WHERE id = ?`, [result.lastInsertRowid]);
    res.status(201).json({ ...row, usage: 0, doc_count: 0 });
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A method with that name or slug already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<MethodRow>(`${SELECT} WHERE id = ?`, [id]);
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
      res.status(409).json({ error: "A method with that name already exists" });
      return;
    }
  }

  try {
    await req.tenantDb!.run(
      "UPDATE methods_of_delivery SET name = ?, slug = ?, status = ? WHERE id = ?",
      [newName, newSlug, newStatus, id],
    );
    const row = await req.tenantDb!.get<MethodRow>(`${SELECT} WHERE id = ?`, [id]);
    const docCount = (await req.tenantDb!.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM document_methods_of_delivery WHERE method_id = ?", [id],
    ))?.n ?? 0;
    res.json({ ...row, usage: docCount, doc_count: docCount });
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A method with that name already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<MethodRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const docCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_methods_of_delivery WHERE method_id = ?", [id],
  ))?.n ?? 0;
  if (docCount > 0) {
    res.status(409).json({
      error: `Cannot delete: method is used by ${docCount} document(s)`,
      doc_count: docCount,
    });
    return;
  }

  await req.tenantDb!.run("DELETE FROM methods_of_delivery WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
