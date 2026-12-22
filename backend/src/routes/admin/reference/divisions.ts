import { Router, type IRouter, type Request, type Response } from "express";

const router: IRouter = Router();

interface DivisionRow {
  id: number;
  tenant_id: number;
  name: string;
  slug: string;
  status: string;
  business_unit_id: number | null;
  created_at: string;
}

interface BrandMini {
  id: number;
  name: string;
}

/** Resolve + validate a business unit id; falls back to the default "General"
 *  BU when none is supplied so every division always belongs to a BU. */
async function resolveBusinessUnitId(
  req: Request,
  raw: unknown,
  /** BU id the row already has — keeping it is allowed even if now inactive. */
  currentId: number | null = null,
): Promise<number | { error: string }> {
  if (raw != null) {
    const buId = Number(raw);
    if (!Number.isFinite(buId)) return { error: "invalid_business_unit_id" };
    if (currentId !== null && buId === currentId) return buId;
    const bu = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM business_units WHERE id = ? AND status = 'active'", [buId],
    );
    if (!bu) return { error: "invalid_business_unit_id" };
    return bu.id;
  }
  const general = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM business_units WHERE slug = 'general'",
  );
  if (!general) return { error: "no_default_business_unit" };
  return general.id;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseBrandIds(raw: unknown): number[] | { error: string } {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return { error: "brand_ids must be an array" };
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    const id = Number(item);
    if (!Number.isInteger(id) || id <= 0) return { error: "invalid_brand_id" };
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Every brand exists and is active. `alreadyLinked` are the brands the division has now: one that was deactivated since
 * stays acceptable, so an existing division can still be saved.
 */
async function validateBrandIds(
  req: Request,
  brandIds: number[],
  alreadyLinked: number[] = [],
): Promise<true | { error: string }> {
  if (brandIds.length === 0) return true;
  for (const brandId of brandIds) {
    const brand = await req.tenantDb!.get<{ id: number; name: string; status: string }>(
      "SELECT id, name, status FROM brands WHERE id = ?",
      [brandId],
    );
    if (!brand) return { error: `invalid_brand_id:${brandId}` };
    if (brand.status !== "active" && !alreadyLinked.includes(brandId)) {
      return { error: `Brand ${brand.name} is inactive. Select an active brand.` };
    }
  }
  return true;
}

async function listBrandsForDivision(req: Request, divisionId: number): Promise<BrandMini[]> {
  return req.tenantDb!.all<BrandMini>(
    `SELECT id, name
       FROM brands
      WHERE id IN (SELECT brand_id FROM division_brands WHERE division_id = ?)
      ORDER BY name ASC`,
    [divisionId],
  );
}

async function syncDivisionBrands(
  req: Request,
  divisionId: number,
  brandIds: number[],
): Promise<void> {
  const tenantId = req.tenantId;
  if (tenantId == null) {
    throw new Error("missing_tenant_id");
  }

  // Delete via tenantDb (scoped when table is registered).
  await req.tenantDb!.run("DELETE FROM division_brands WHERE division_id = ?", [divisionId]);

  // Insert with explicit tenant_id via .raw — do not rely on TENANT_SCOPED_TABLES
  // injection alone (pnpm start serves dist/; new table registrations need a rebuild).
  for (const brandId of brandIds) {
    await req.tenantDb!.raw.run(
      `INSERT INTO division_brands (tenant_id, division_id, brand_id)
       VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [tenantId, divisionId, brandId],
    );
  }
}

async function enrichDivision(req: Request, d: DivisionRow) {
  const docCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM documents WHERE division_id = ?",
    [d.id],
  ))?.n ?? 0;
  const userCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_divisions WHERE division_id = ?",
    [d.id],
  ))?.n ?? 0;
  const brands = await listBrandsForDivision(req, d.id);
  return {
    ...d,
    usage: docCount + userCount,
    doc_count: docCount,
    user_count: userCount,
    brand_count: brands.length,
    brand_ids: brands.map((b) => b.id),
    brands,
  };
}

const SELECT = `SELECT id, tenant_id, name, slug, status, business_unit_id,
  (SELECT bu.name FROM business_units bu WHERE bu.id = divisions.business_unit_id) AS business_unit_name,
  created_at FROM divisions`;

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<DivisionRow>(`${SELECT} ORDER BY name`);
  const withUsage = await Promise.all(rows.map((d) => enrichDivision(req, d)));
  res.json(withUsage);
});

router.post("/", async (req: Request, res: Response) => {
  const { name, status = "active", business_unit_id, brand_ids: rawBrandIds } = req.body ?? {};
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
    res.status(409).json({ error: "A division with that name already exists" });
    return;
  }
  const buResolved = await resolveBusinessUnitId(req, business_unit_id);
  if (typeof buResolved !== "number") {
    res.status(400).json({ error: buResolved.error });
    return;
  }
  const brandIds = parseBrandIds(rawBrandIds);
  if (!Array.isArray(brandIds)) {
    res.status(400).json({ error: brandIds.error });
    return;
  }
  const brandsOk = await validateBrandIds(req, brandIds);
  if (brandsOk !== true) {
    res.status(400).json({ error: brandsOk.error });
    return;
  }
  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO divisions (name, slug, status, business_unit_id) VALUES (?, ?, ?, ?)",
      [trimmed, slug, status === "inactive" ? "inactive" : "active", buResolved],
    );
    const newId = Number(result.lastInsertRowid);
    await syncDivisionBrands(req, newId, brandIds);
    const row = await req.tenantDb!.get<DivisionRow>(`${SELECT} WHERE id = ?`, [newId]);
    res.status(201).json(await enrichDivision(req, row!));
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A division with that name or slug already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<DivisionRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, status, business_unit_id, brand_ids: rawBrandIds } = req.body ?? {};
  let newBuId = existing.business_unit_id;
  if (business_unit_id !== undefined) {
    const buResolved = await resolveBusinessUnitId(req, business_unit_id, existing.business_unit_id);
    if (typeof buResolved !== "number") {
      res.status(400).json({ error: buResolved.error });
      return;
    }
    newBuId = buResolved;
  }
  const newName = (typeof name === "string" && name.trim()) ? name.trim() : existing.name;
  const newStatus = status === "active" || status === "inactive" ? status : existing.status;
  const newSlug = newName !== existing.name ? slugify(newName) : existing.slug;

  if (newName !== existing.name) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${SELECT} WHERE LOWER(name) = LOWER(?) AND id != ?`,
      [newName, id],
    );
    if (conflict) {
      res.status(409).json({ error: "A division with that name already exists" });
      return;
    }
  }

  let brandIds: number[] | null = null;
  if (rawBrandIds !== undefined) {
    const parsed = parseBrandIds(rawBrandIds);
    if (!Array.isArray(parsed)) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const linkedNow = (await listBrandsForDivision(req, id)).map((b) => Number(b.id));
    const brandsOk = await validateBrandIds(req, parsed, linkedNow);
    if (brandsOk !== true) {
      res.status(400).json({ error: brandsOk.error });
      return;
    }
    brandIds = parsed;
  }

  try {
    await req.tenantDb!.run(
      "UPDATE divisions SET name = ?, slug = ?, status = ?, business_unit_id = ? WHERE id = ?",
      [newName, newSlug, newStatus, newBuId, id],
    );
    if (brandIds != null) {
      await syncDivisionBrands(req, id, brandIds);
    }
    const row = await req.tenantDb!.get<DivisionRow>(`${SELECT} WHERE id = ?`, [id]);
    res.json(await enrichDivision(req, row!));
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "A division with that name already exists" });
    } else {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<DivisionRow>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const docCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM documents WHERE division_id = ?", [id],
  ))?.n ?? 0;
  const userCount = (await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM user_divisions WHERE division_id = ?", [id],
  ))?.n ?? 0;
  const total = docCount + userCount;
  if (total > 0) {
    res.status(409).json({
      error: `Cannot delete: division is assigned to ${docCount} document(s) and ${userCount} user(s)`,
      doc_count: docCount,
      user_count: userCount,
    });
    return;
  }

  await req.tenantDb!.run("DELETE FROM divisions WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
