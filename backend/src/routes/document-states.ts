import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin";
import { withTransaction } from "../db/pg/index";
import { getTenantDb } from "../db/pg/tenantDb";

const router: IRouter = Router();

router.use(requireUser);

export interface DocumentStateRow {
  id: number;
  tenant_id: number;
  name: string;
  slug: string;
  description: string | null;
  color: string;
  sort_order: number;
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

const SELECT =
  "SELECT id, tenant_id, name, slug, description, color, sort_order, status, created_at FROM document_states";

async function withUsage(req: Request, row: DocumentStateRow) {
  const stageCount =
    (await req.tenantDb!.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM stages WHERE document_state_id = ?",
      [row.id],
    ))?.n ?? 0;
  return { ...row, stage_count: stageCount, usage: stageCount };
}

// List — any authenticated tenant user (documents list needs names/colors).
// ?active=1 filters to active states only.
router.get("/", async (req: Request, res: Response) => {
  const activeOnly = req.query["active"] === "1";
  const rows = await req.tenantDb!.all<DocumentStateRow>(
    `${SELECT}${activeOnly ? " WHERE status = 'active'" : ""} ORDER BY sort_order, id`,
  );
  res.json(await Promise.all(rows.map((r) => withUsage(req, r))));
});

// Writes are tenant-admin only.
router.post("/", requireTenantAdmin, async (req: Request, res: Response) => {
  const { name, description = null, color = "#64748B", status = "active" } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  const trimmed = name.trim();
  const slug = slugify(trimmed);
  if (!slug) { res.status(400).json({ error: "name produces an invalid slug" }); return; }
  if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(color)) {
    res.status(400).json({ error: "color must be a hex value like #16A34A" });
    return;
  }
  const exists = await req.tenantDb!.get<{ id: number }>(
    `${SELECT} WHERE LOWER(name) = LOWER(?)`, [trimmed],
  );
  if (exists) { res.status(409).json({ error: "A state with that name already exists" }); return; }
  const maxRow = await req.tenantDb!.get<{ m: number | null }>(
    "SELECT MAX(sort_order) AS m FROM document_states",
  );
  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO document_states (name, slug, description, color, sort_order, status) VALUES (?, ?, ?, ?, ?, ?)",
      [
        trimmed,
        slug,
        typeof description === "string" && description.trim() ? description.trim() : null,
        color,
        (maxRow?.m ?? -1) + 1,
        status === "inactive" ? "inactive" : "active",
      ],
    );
    const row = await req.tenantDb!.get<DocumentStateRow>(`${SELECT} WHERE id = ?`, [result.lastInsertRowid]);
    res.status(201).json({ ...row!, stage_count: 0, usage: 0 });
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A state with that name or slug already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

// Reorder must come before /:id
router.put("/reorder", requireTenantAdmin, async (req: Request, res: Response) => {
  const body = req.body;
  if (!Array.isArray(body)) { res.status(400).json({ error: "body must be an array" }); return; }
  for (const it of body) {
    if (!it || typeof it.id !== "number" || typeof it.sort_order !== "number") {
      res.status(400).json({ error: "each item must have numeric id and sort_order" });
      return;
    }
    const s = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM document_states WHERE id = ?", [it.id],
    );
    if (!s) { res.status(400).json({ error: `state ${it.id} not found` }); return; }
  }
  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    for (const it of body as Array<{ id: number; sort_order: number }>) {
      await tdb.run("UPDATE document_states SET sort_order = ? WHERE id = ?", [it.sort_order, it.id]);
    }
  });
  const rows = await req.tenantDb!.all<DocumentStateRow>(`${SELECT} ORDER BY sort_order, id`);
  res.json(await Promise.all(rows.map((r) => withUsage(req, r))));
});

router.patch("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<DocumentStateRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, description, color, status } = req.body ?? {};
  const newName = typeof name === "string" && name.trim() ? name.trim() : existing.name;
  const newSlug = newName !== existing.name ? slugify(newName) : existing.slug;
  const newDesc =
    description === undefined
      ? existing.description
      : typeof description === "string" && description.trim()
      ? description.trim()
      : null;
  let newColor = existing.color;
  if (color !== undefined) {
    if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(color)) {
      res.status(400).json({ error: "color must be a hex value like #16A34A" });
      return;
    }
    newColor = color;
  }
  const newStatus = status === "active" || status === "inactive" ? status : existing.status;

  if (newName !== existing.name) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${SELECT} WHERE LOWER(name) = LOWER(?) AND id != ?`, [newName, id],
    );
    if (conflict) { res.status(409).json({ error: "A state with that name already exists" }); return; }
  }

  try {
    await req.tenantDb!.run(
      "UPDATE document_states SET name = ?, slug = ?, description = ?, color = ?, status = ? WHERE id = ?",
      [newName, newSlug, newDesc, newColor, newStatus, id],
    );
    const row = await req.tenantDb!.get<DocumentStateRow>(`${SELECT} WHERE id = ?`, [id]);
    res.json(await withUsage(req, row!));
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A state with that name already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.delete("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<DocumentStateRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const stageCount =
    (await req.tenantDb!.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM stages WHERE document_state_id = ?", [id],
    ))?.n ?? 0;
  if (stageCount > 0) {
    res.status(409).json({
      error: `Cannot delete: state is mapped to ${stageCount} workflow stage(s)`,
      stage_count: stageCount,
    });
    return;
  }

  await req.tenantDb!.run("DELETE FROM document_states WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
