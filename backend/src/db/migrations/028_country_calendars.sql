-- Step 25 (demo slice): Per-country business calendars + holiday lists.
-- Tenant-scoped. Each calendar describes one country's work-week pattern
-- and a list of explicit holiday dates for the current year. Admins
-- configure these in the demo, but the SLA math is NOT yet wired through
-- to use them — the calculator integration ships in pilot week 1.
--
-- work_week_pattern is a JSON object keyed by lowercase day name:
--   {"mon":true,"tue":true,"wed":true,"thu":true,"fri":true,"sat":false,"sun":false}
-- alternating_saturday_pattern is NULL or 'second_fourth_off' (India-style
--   where Sat is a work day on weeks 1/3/5 but off on weeks 2/4 of each month).
-- Slot 028: 027 was skus.sql (Step 23). Steps 24 was reserved/skipped per
--   the seed sequencing — see hetero.ts seedStep23Skus header note.
CREATE TABLE IF NOT EXISTS country_calendars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  country_code TEXT NOT NULL,
  country_name TEXT NOT NULL,
  work_week_pattern TEXT NOT NULL,
  alternating_saturday_pattern TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, country_code)
);

CREATE INDEX IF NOT EXISTS idx_country_calendars_tenant
  ON country_calendars (tenant_id, country_code);

CREATE TABLE IF NOT EXISTS country_holidays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  country_calendar_id INTEGER NOT NULL REFERENCES country_calendars(id) ON DELETE CASCADE,
  holiday_date TEXT NOT NULL,
  label TEXT NOT NULL,
  is_recurring INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (country_calendar_id, holiday_date)
);

CREATE INDEX IF NOT EXISTS idx_country_holidays_date
  ON country_holidays (country_calendar_id, holiday_date);
