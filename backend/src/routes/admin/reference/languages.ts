import { Router, type IRouter, type Request, type Response } from "express";
import { requireTenantAdmin } from "../../../middleware/requireTenantAdmin.js";

const router: IRouter = Router();

interface LangRow {
  id: number;
  tenant_id: number;
  name: string;
  slug: string;
  country_association: string;
  countries_json: string | null;
  status: string;
  sort_order: number;
  created_at: string;
  doc_count: number;
}

function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

const SELECT = `
  SELECT l.id, l.tenant_id, l.name, l.slug, l.country_association, l.countries_json,
         l.status, l.sort_order, l.created_at,
         (SELECT COUNT(*) FROM documents d WHERE d.tenant_id = l.tenant_id
            AND d.languages_json IS NOT NULL
            AND POSITION(LOWER(l.slug) IN LOWER(d.languages_json)) > 0
         ) AS doc_count
  FROM languages l
`;

function parseCountries(row: LangRow): string[] {
  if (!row.countries_json) return [];
  try { return JSON.parse(row.countries_json) as string[]; } catch { return []; }
}

function withMeta(row: LangRow) {
  return { ...row, countries: parseCountries(row) };
}

// Parse countries_json from the request body — the frontend sends it as a JSON
// string (e.g. '["IN","GB"]') or null. Fall back to a `countries` array field
// for backwards-compatibility.
function requestedCountryCodes(
  body: Record<string, unknown>,
): string[] | null {
  if (typeof body.countries_json === "string" && body.countries_json) {
    try {
      const parsed = JSON.parse(body.countries_json) as unknown;
      if (!Array.isArray(parsed)) return null;
      return [...new Set(parsed.map((code) => String(code).trim().toUpperCase()).filter(Boolean))];
    } catch {
      return null;
    }
  }
  if (Array.isArray(body.countries)) {
    return [...new Set(body.countries.map((code) => String(code).trim().toUpperCase()).filter(Boolean))];
  }
  return [];
}

async function validatedCountriesJson(
  req: Request,
  body: Record<string, unknown>,
  association: string,
): Promise<{ value: string | null; error?: string }> {
  if (association !== "country-specific") return { value: null };
  const requested = requestedCountryCodes(body);
  if (!requested) return { value: null, error: "Country Codes must be a valid list." };
  if (requested.length === 0) {
    return { value: null, error: "Select at least one Country Code from Country Reference Data." };
  }

  const countries = await req.tenantDb!.all<{ country_code: string }>(
    "SELECT country_code FROM countries_in_scope ORDER BY country_code",
  );
  const available = new Set(countries.map((country) => country.country_code.toUpperCase()));
  const unknown = requested.filter((code) => !available.has(code));
  if (unknown.length > 0) {
    return {
      value: null,
      error: `Unknown Country Code${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Select values from Country Reference Data.`,
    };
  }
  return { value: JSON.stringify(requested) };
}

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<LangRow>(`${SELECT} ORDER BY l.sort_order ASC, l.name ASC`);
  res.json(rows.map(withMeta));
});

router.post("/", requireTenantAdmin, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) { res.status(400).json({ error: "name is required" }); return; }

  const slug = slugify(name);
  if (!slug) { res.status(400).json({ error: "name produces an invalid slug" }); return; }

  const association =
    body.country_association === "country-specific" ? "country-specific" : "common";
  const countriesResult = await validatedCountriesJson(req, body, association);
  if (countriesResult.error) { res.status(400).json({ error: countriesResult.error }); return; }
  const countriesJson = countriesResult.value;
  const status = body.status === "inactive" ? "inactive" : "active";
  const sortOrder = Number.isFinite(Number(body.sort_order)) ? Number(body.sort_order) : 0;

  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO languages (name, slug, country_association, countries_json, status, sort_order) VALUES (?, ?, ?, ?, ?, ?)",
      [name, slug, association, countriesJson, status, sortOrder],
    );
    const row = await req.tenantDb!.get<LangRow>(`${SELECT} WHERE l.id = ?`, [result.lastInsertRowid]);
    res.status(201).json(row ? withMeta(row) : null);
  } catch (e: unknown) {
    const code = (e as { code?: string } | null)?.code;
    if (code === "23505") { res.status(409).json({ error: "A language with that name or slug already exists" }); }
    else { res.status(500).json({ error: e instanceof Error ? e.message : String(e) }); }
  }
});

router.patch("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<LangRow>(`${SELECT} WHERE l.id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const newName = typeof body.name === "string" && body.name.trim()
    ? body.name.trim() : existing.name;
  const newAssoc = body.country_association === "common" || body.country_association === "country-specific"
    ? (body.country_association as string) : existing.country_association;
  let newCountriesJson = existing.countries_json;
  if (newAssoc === "common") {
    newCountriesJson = null;
  } else if (body.countries_json !== undefined || body.countries !== undefined || existing.country_association !== newAssoc) {
    const countriesResult = await validatedCountriesJson(req, body, newAssoc);
    if (countriesResult.error) { res.status(400).json({ error: countriesResult.error }); return; }
    newCountriesJson = countriesResult.value;
  } else {
    const countriesResult = await validatedCountriesJson(
      req,
      { countries_json: existing.countries_json },
      newAssoc,
    );
    if (countriesResult.error) { res.status(400).json({ error: countriesResult.error }); return; }
    newCountriesJson = countriesResult.value;
  }
  const newStatus = body.status === "active" || body.status === "inactive"
    ? body.status : existing.status;
  const newOrder = body.sort_order != null && Number.isFinite(Number(body.sort_order))
    ? Number(body.sort_order) : existing.sort_order;

  await req.tenantDb!.run(
    "UPDATE languages SET name = ?, country_association = ?, countries_json = ?, status = ?, sort_order = ? WHERE id = ?",
    [newName, newAssoc, newCountriesJson, newStatus, newOrder, id],
  );
  const updated = await req.tenantDb!.get<LangRow>(`${SELECT} WHERE l.id = ?`, [id]);
  res.json(updated ? withMeta(updated) : null);
});

router.delete("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<LangRow>(`${SELECT} WHERE l.id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  if ((existing.doc_count ?? 0) > 0) {
    res.status(409).json({ error: "language_in_use", doc_count: existing.doc_count }); return;
  }
  await req.tenantDb!.run("DELETE FROM languages WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
