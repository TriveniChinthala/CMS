import { Router, type IRouter, type Request, type Response } from "express";
import { requireTenantAdmin } from "../../../middleware/requireTenantAdmin";
import {
  canonicalCountryCode, countryCodeVariants, isKnownCountryCode, mergeCountryRows,
} from "../../../lib/countryCodes";

const router: IRouter = Router();

interface CountryRow {
  id: number;
  tenant_id: number;
  country_code: string;
  country_name: string | null;
  is_home: number;
  created_at: string;
}

function parse(row: CountryRow) {
  return { ...row, is_home: Boolean(row.is_home) };
}

const SELECT = "SELECT id, tenant_id, country_code, country_name, is_home, created_at FROM countries_in_scope";

// M13 — every picker in the app reads this list, so by default each country
// appears ONCE, under the canonical code (lib/countryCodes.ts), even when the
// tenant holds it as both "IN" and "IND"; the entry is the row stored under
// the canonical code when there is one and lists the folded spellings in
// alias_codes. ?include_aliases=1 (the admin Countries screen) returns every
// stored row instead, each with its canonical_code and, for a row stored
// under a non-canonical spelling, alias_of.
router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<CountryRow>(`${SELECT} ORDER BY country_code`);
  const all = req.query.include_aliases === "1" || req.query.include_aliases === "true";
  if (all) {
    res.json(rows.map((r) => {
      const canonical = canonicalCountryCode(r.country_code) ?? r.country_code;
      return { ...parse(r), canonical_code: canonical, alias_of: canonical !== r.country_code ? canonical : null };
    }));
    return;
  }
  res.json(mergeCountryRows(rows.map(parse)).sort((a, b) => a.country_code.localeCompare(b.country_code)));
});

/**
 * A code the admin entered — either ISO set is accepted and stored canonical.
 * Refuses a country the tenant already holds under another spelling (that
 * would recreate the duplicate).
 */
async function validCode(req: Request, raw: string, selfId: number | null): Promise<{ code: string } | { error: string; status: number }> {
  const input = raw.trim().toUpperCase();
  // A 3-letter code is accepted as before (alpha-3); a 2-letter one only when
  // it is a known ISO alpha-2 code, which is then stored canonical.
  if (!/^[A-Z]{3}$/.test(input) && !(/^[A-Z]{2}$/.test(input) && isKnownCountryCode(input))) {
    return { status: 400, error: "country_code must be a 3-letter ISO 3166-1 alpha-3 code (a known alpha-2 code is converted)" };
  }
  const code = canonicalCountryCode(input)!;
  const variants = countryCodeVariants(input);
  const clash = await req.tenantDb!.get<{ id: number; country_code: string }>(
    `SELECT id, country_code FROM countries_in_scope WHERE country_code IN (${variants.map(() => "?").join(",")})${selfId !== null ? " AND id <> ?" : ""} LIMIT 1`,
    selfId !== null ? [...variants, selfId] : variants,
  );
  if (clash) return { status: 409, error: `country_code already exists for this tenant (as ${clash.country_code})` };
  return { code };
}

// Country registry maintenance remains an administration-only operation.
// The read route above is intentionally available to authenticated tenant
// users because PI creation needs the tenant's registered country list.
router.use(requireTenantAdmin);

router.post("/", async (req: Request, res: Response) => {
  const { country_code, country_name, is_home = false } = req.body ?? {};
  if (!country_code || typeof country_code !== "string" || !country_code.trim()) {
    res.status(400).json({ error: "country_code is required" }); return;
  }
  const checked = await validCode(req, country_code, null);
  if ("error" in checked) { res.status(checked.status).json({ error: checked.error }); return; }
  const code = checked.code;
  try {
    const result = await req.tenantDb!.run(
      "INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES (?, ?, ?)",
      [code, country_name ?? null, is_home ? 1 : 0],
    );
    const row = await req.tenantDb!.get<CountryRow>(`${SELECT} WHERE id = ?`, [result.lastInsertRowid]);
    res.status(201).json(parse(row!));
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "country_code already exists for this tenant" });
    } else {
      throw err;
    }
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { country_code, country_name, is_home = false } = req.body ?? {};
  if (!country_code || typeof country_code !== "string" || !country_code.trim()) {
    res.status(400).json({ error: "country_code is required" }); return;
  }
  const checked = await validCode(req, country_code, id);
  if ("error" in checked) { res.status(checked.status).json({ error: checked.error }); return; }
  const code = checked.code;
  try {
    await req.tenantDb!.run(
      "UPDATE countries_in_scope SET country_code = ?, country_name = ?, is_home = ? WHERE id = ?",
      [code, country_name ?? null, is_home ? 1 : 0, id],
    );
    const row = await req.tenantDb!.get<CountryRow>(`${SELECT} WHERE id = ?`, [id]);
    res.json(parse(row!));
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "country_code already exists for this tenant" });
    } else {
      throw err;
    }
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  await req.tenantDb!.run("DELETE FROM countries_in_scope WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
