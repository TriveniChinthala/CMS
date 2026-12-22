-- ---------------------------------------------------------------------------
-- 119 — Helpers for the server-side Documents list filters (beta blocker B3)
--
-- The Documents list used to fetch EVERY visible document whenever a sidebar
-- filter was on and filter in the browser. Those filters now run in SQL
-- (services/documentSearch.ts), and several of them read values that live in
-- free-form TEXT columns written as JSON or timestamp strings:
--
--   documents.countries_json / languages_json   JSON arrays of codes
--   document_versions.data_json                 metadata chips (audience, …)
--   documents.expires_at / created_at, document_transitions.performed_at
--   country_holidays.holiday_date
--
-- The browser parsed those with try/catch, so one malformed row degraded to
-- "no value". A bare ::jsonb / ::date cast would instead abort the whole query
-- for the whole tenant. These functions are the SQL form of that try/catch.
--
-- Written with EXCEPTION blocks rather than pg_input_is_valid() so the
-- migration does not pin the schema to PostgreSQL 16+ (see 081 for the same
-- decision).
--
-- Working-day maths mirrors services/expiry.ts computeWorkingDaysRemaining:
-- calendar days in (from, to], Saturdays/Sundays and the calendar's holidays
-- excluded, negative when `to` is before `from`. All dates are UTC dates.
-- ---------------------------------------------------------------------------

-- JSON array of scalars -> text[] (JSON.parse + String() per element).
-- Anything that is not a JSON array yields an empty array.
CREATE OR REPLACE FUNCTION cms_json_array_text(doc text)
RETURNS text[] LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $fn$
DECLARE v jsonb;
BEGIN
  IF doc IS NULL OR doc = '' THEN RETURN '{}'::text[]; END IF;
  BEGIN
    v := doc::jsonb;
  EXCEPTION WHEN others THEN
    RETURN '{}'::text[];
  END;
  IF jsonb_typeof(v) <> 'array' THEN RETURN '{}'::text[]; END IF;
  RETURN ARRAY(SELECT e FROM jsonb_array_elements_text(v) AS e WHERE e IS NOT NULL);
END
$fn$;

-- Text -> jsonb, or NULL when it is not valid JSON. Parsed once per row and
-- then read with the pure functions below.
CREATE OR REPLACE FUNCTION cms_try_jsonb(doc text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $fn$
BEGIN
  IF doc IS NULL OR doc = '' THEN RETURN NULL; END IF;
  RETURN doc::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$fn$;

-- One key of a JSON object -> text[]: an array value gives its elements, a
-- scalar gives itself, null / missing / object gives nothing; a non-object
-- document gives nothing. Mirrors how the list builds metadata chips from a
-- version's data_json.
-- (plpgsql rather than an inlinable SQL function: the argument is referenced
-- several times, so an inlined body would re-evaluate the caller's parse.)
CREATE OR REPLACE FUNCTION cms_jsonb_key_values(v jsonb, key text)
RETURNS text[] LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $fn$
DECLARE x jsonb;
BEGIN
  IF v IS NULL OR jsonb_typeof(v) <> 'object' THEN RETURN '{}'::text[]; END IF;
  x := v -> key;
  IF x IS NULL THEN RETURN '{}'::text[]; END IF;
  IF jsonb_typeof(x) = 'array' THEN
    RETURN ARRAY(SELECT e FROM jsonb_array_elements_text(x) AS e WHERE e IS NOT NULL);
  END IF;
  IF jsonb_typeof(x) IN ('string', 'number', 'boolean') THEN
    RETURN ARRAY[x #>> '{}'];
  END IF;
  RETURN '{}'::text[];
END
$fn$;

-- Leading YYYY-MM-DD of a stored timestamp/date string -> date, or NULL.
CREATE OR REPLACE FUNCTION cms_try_date(t text)
RETURNS date LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $fn$
BEGIN
  IF t IS NULL OR t !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN RETURN NULL; END IF;
  RETURN substr(t, 1, 10)::date;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$fn$;

-- Stored timestamp string -> UTC wall-clock timestamp, or NULL.
--
-- The app writes two shapes: 'YYYY-MM-DD HH24:MI:SS' (column defaults, already
-- UTC, no offset) and JavaScript ISO strings ('…T…Z'). A string WITH an offset
-- is converted to UTC; one without is taken as UTC as written — never as the
-- session time zone, which is what a plain ::timestamptz cast would do.
-- STABLE (not IMMUTABLE) because the offset conversion goes through timestamptz.
CREATE OR REPLACE FUNCTION cms_utc_timestamp(t text)
RETURNS timestamp LANGUAGE plpgsql STABLE PARALLEL SAFE AS $fn$
BEGIN
  IF t IS NULL OR btrim(t) = '' THEN RETURN NULL; END IF;
  IF t ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}.*([Zz]|[+-][0-9]{2}(:?[0-9]{2})?)$' THEN
    RETURN (t::timestamptz) AT TIME ZONE 'UTC';
  END IF;
  RETURN t::timestamp;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$fn$;

-- Mon–Fri days in (DATE '1970-01-04', x]; differences give weekday counts.
CREATE OR REPLACE FUNCTION cms_weekday_index(x date)
RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT 5 * floor((x - DATE '1970-01-04') / 7.0)::bigint
       + least((x - DATE '1970-01-04') - 7 * floor((x - DATE '1970-01-04') / 7.0)::bigint, 5)
$fn$;

-- Signed working days in (a, b] for a calendar (NULL calendar = weekends only).
-- Reads country_holidays by calendar id; callers resolve the calendar id with
-- their own tenant clause, so the id alone is already tenant-bound.
CREATE OR REPLACE FUNCTION cms_working_days(a date, b date, cal integer)
RETURNS integer LANGUAGE plpgsql STABLE PARALLEL SAFE AS $fn$
DECLARE
  lo date; hi date; sgn integer; n bigint; h bigint;
BEGIN
  IF a IS NULL OR b IS NULL THEN RETURN NULL; END IF;
  IF b >= a THEN lo := a; hi := b; sgn := 1; ELSE lo := b; hi := a; sgn := -1; END IF;
  n := cms_weekday_index(hi) - cms_weekday_index(lo);
  IF cal IS NOT NULL AND n > 0 THEN
    SELECT count(DISTINCT s.hd) INTO h
      FROM (SELECT cms_try_date(ch.holiday_date) AS hd
              FROM country_holidays ch
             WHERE ch.country_calendar_id = cal
               AND ch.holiday_date > lo::text
               AND ch.holiday_date < (hi + 1)::text) s
     WHERE s.hd IS NOT NULL AND s.hd > lo AND s.hd <= hi
       AND extract(isodow FROM s.hd) < 6;
    n := n - COALESCE(h, 0);
  END IF;
  RETURN sgn * n;
END
$fn$;
