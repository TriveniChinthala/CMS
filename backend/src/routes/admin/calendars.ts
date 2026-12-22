import { Router, type IRouter, type Request, type Response } from "express";

// Step 25 (demo slice) + CMS-113: country-calendar admin CRUD.
// Tenant-admin-gated at the parent router. list, detail (with holidays),
// create, patch (work_week_pattern + alternating_saturday_pattern), add
// holiday, delete holiday. Still no delete-calendar -- nothing in the
// product yet needs to remove one, and the seeded demo calendars should
// stay put. country_code/country_name are read-only after creation.
//
// SLA math is NOT yet wired through to consume these tables. The wiring
// ships in pilot week 1 per the demo-safe slice scope (see /admin/calendars
// page status banner).
const router: IRouter = Router();

type Calendar = {
  id: number;
  country_code: string;
  country_name: string;
  work_week_pattern: string;
  alternating_saturday_pattern: string | null;
  updated_at: string;
};

type Holiday = {
  id: number;
  country_calendar_id: number;
  holiday_date: string;
  label: string;
};

const VALID_DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const VALID_ALT_SAT = new Set([null, "second_fourth_off"]);

function parseWorkWeek(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, boolean> = {};
  for (const day of VALID_DAYS) {
    if (typeof obj[day] !== "boolean") return null;
    out[day] = obj[day] as boolean;
  }
  return JSON.stringify(out);
}

router.get("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const cals = await tdb.all<Calendar & { holiday_count: number }>(
    `SELECT c.id, c.country_code, c.country_name, c.work_week_pattern,
            c.alternating_saturday_pattern, c.updated_at,
            (SELECT COUNT(*) FROM country_holidays h WHERE h.country_calendar_id = c.id) AS holiday_count
       FROM country_calendars c
      ORDER BY c.country_name ASC`,
  );
  res.json(cals);
});

// Calendars can only be created for countries already in Reference Data
// (countries_in_scope). country_code/country_name are read-only after
// creation; edit the work week afterward via PATCH.
const DEFAULT_WORK_WEEK = JSON.stringify({
  mon: true, tue: true, wed: true, thu: true, fri: true, sat: false, sun: false,
});

router.post("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const body = req.body as { country_code?: unknown; country_name?: unknown };
  const countryCode = typeof body.country_code === "string" ? body.country_code.trim().toUpperCase() : "";

  if (!/^[A-Z]{2,3}$/.test(countryCode)) {
    res.status(400).json({ error: "invalid_country_code" });
    return;
  }

  const scoped = await tdb.get<{ country_code: string; country_name: string | null }>(
    `SELECT country_code, country_name FROM countries_in_scope WHERE UPPER(country_code) = ?`,
    [countryCode],
  );
  if (!scoped) {
    res.status(400).json({
      error: "country_not_in_reference_data",
      message: "Country must exist in Reference Data (Countries in Scope).",
    });
    return;
  }

  const countryName = (scoped.country_name ?? "").trim()
    || (typeof body.country_name === "string" ? body.country_name.trim() : "")
    || scoped.country_code;
  if (!countryName || countryName.length > 120) {
    res.status(400).json({ error: "invalid_country_name" });
    return;
  }

  try {
    const result = await tdb.run(
      `INSERT INTO country_calendars (country_code, country_name, work_week_pattern)
       VALUES (?, ?, ?)`,
      [scoped.country_code, countryName, DEFAULT_WORK_WEEK],
    );
    const created = await tdb.get<Calendar>(
      `SELECT id, country_code, country_name, work_week_pattern, alternating_saturday_pattern, updated_at
         FROM country_calendars WHERE id = ?`,
      [result.lastInsertRowid],
    );
    res.status(201).json({ ...created, holiday_count: 0 });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "calendar_already_exists" });
      return;
    }
    throw err;
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  const cal = await tdb.get<Calendar>(
    `SELECT id, country_code, country_name, work_week_pattern,
            alternating_saturday_pattern, updated_at
       FROM country_calendars WHERE id = ?`,
    [id],
  );
  if (!cal) {
    res.status(404).json({ error: "calendar_not_found" });
    return;
  }
  const holidays = await tdb.all<Holiday>(
    `SELECT id, country_calendar_id, holiday_date, label
       FROM country_holidays
      WHERE country_calendar_id = ?
      ORDER BY holiday_date ASC`,
    [id],
  );
  res.json({ ...cal, holidays });
});

router.patch("/:id", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  const body = req.body as {
    work_week_pattern?: unknown;
    alternating_saturday_pattern?: string | null;
  };

  const exists = await tdb.get<{ id: number }>(
    `SELECT id FROM country_calendars WHERE id = ?`,
    [id],
  );
  if (!exists) {
    res.status(404).json({ error: "calendar_not_found" });
    return;
  }

  const updates: string[] = [];
  const params: unknown[] = [];

  if (body.work_week_pattern !== undefined) {
    const json = parseWorkWeek(body.work_week_pattern);
    if (!json) {
      res.status(400).json({ error: "invalid_work_week_pattern" });
      return;
    }
    updates.push("work_week_pattern = ?");
    params.push(json);
  }

  if (body.alternating_saturday_pattern !== undefined) {
    const v = body.alternating_saturday_pattern;
    if (!VALID_ALT_SAT.has(v as null)) {
      res.status(400).json({ error: "invalid_alternating_saturday_pattern" });
      return;
    }
    updates.push("alternating_saturday_pattern = ?");
    params.push(v);
  }

  if (updates.length === 0) {
    res.status(400).json({ error: "no_changes" });
    return;
  }

  updates.push("updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')");
  params.push(id);
  await tdb.run(
    `UPDATE country_calendars SET ${updates.join(", ")} WHERE id = ?`,
    params,
  );
  res.status(204).end();
});

router.post("/:id/holidays", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  const { holiday_date, label } = req.body as {
    holiday_date?: string;
    label?: string;
  };

  if (typeof holiday_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(holiday_date)) {
    res.status(400).json({ error: "invalid_holiday_date" });
    return;
  }
  if (typeof label !== "string" || label.trim().length === 0 || label.length > 200) {
    res.status(400).json({ error: "invalid_label" });
    return;
  }

  const cal = await tdb.get<{ id: number }>(
    `SELECT id FROM country_calendars WHERE id = ?`,
    [id],
  );
  if (!cal) {
    res.status(404).json({ error: "calendar_not_found" });
    return;
  }

  try {
    const result = await tdb.run(
      `INSERT INTO country_holidays (country_calendar_id, holiday_date, label)
       VALUES (?, ?, ?)`,
      [id, holiday_date, label.trim()],
    );
    await tdb.run(
      `UPDATE country_calendars SET updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?`,
      [id],
    );
    res.status(201).json({
      id: result.lastInsertRowid,
      country_calendar_id: id,
      holiday_date,
      label: label.trim(),
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23505") {
      res.status(409).json({ error: "duplicate_holiday_date" });
      return;
    }
    throw err;
  }
});

router.delete("/:id/holidays/:hid", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  const hid = Number(req.params.hid);
  const result = await tdb.run(
    `DELETE FROM country_holidays
      WHERE id = ? AND country_calendar_id = ?`,
    [hid, id],
  );
  if (result.changes === 0) {
    res.status(404).json({ error: "holiday_not_found" });
    return;
  }
  await tdb.run(
    `UPDATE country_calendars SET updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?`,
    [id],
  );
  res.status(204).end();
});

export default router;
