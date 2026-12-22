// ---------------------------------------------------------------------------
// Operator-based filter compiler for the Insights & Analytics dashboard.
//
// Filters arrive as a JSON array of { field, op, values } and compile into a
// parameterized SQL predicate over the `documents d` alias — values are NEVER
// string-concatenated into SQL. Field + operator are validated against a
// whitelist; unknown entries are rejected with a 400-able error.
//
// Date operators are computed in the USER'S timezone (users.timezone, default
// Asia/Kolkata), mirroring Veeva Vault behavior — boundaries are resolved to
// UTC datetime strings in Node and compared against the stored UTC timestamps.
//
// Run-time tokens (resolved at execution, not stored):
//   - "@current_user" on user-type fields → the logged-in user's id.
//   - date ops "today" / "this_week" / "this_month" → ranges in user tz.
//
// OUT OF SCOPE (future report-builder framework, do not build here):
//   - free-form "pick any field + formula editor" building
//   - Relationship Constraint filters (multi-object report types only)
// ---------------------------------------------------------------------------

import { canonicalCountryCode, canonicalCountrySql } from "../lib/countryCodes.js";

export type FilterKind = "picklist" | "text" | "user" | "number" | "date";

interface FieldDef {
  kind: FilterKind;
  col: string; // column expression on the documents alias `d`
  label: string;
  /** Folds a filter value onto the form `col` produces (M13: country codes). */
  normalise?: (v: string | number) => string | number;
}

export const FILTER_FIELDS: Record<string, FieldDef> = {
  brand: { kind: "picklist", col: "d.brand_id", label: "Brand" },
  therapy_area: { kind: "picklist", col: "d.therapy_area_id", label: "Therapy Area" },
  molecule: { kind: "picklist", col: "d.molecule_id", label: "Molecule" },
  division: { kind: "picklist", col: "d.division_id", label: "Division" },
  stage: { kind: "picklist", col: "d.current_stage_id", label: "Stage" },
  lifecycle: { kind: "picklist", col: "d.lifecycle_id", label: "Workflow" },
  // M13 — "IN" and "IND" are one country: compared on the canonical code.
  country: {
    kind: "text", col: canonicalCountrySql("d.target_country"), label: "Country",
    normalise: (v) => canonicalCountryCode(v) ?? v,
  },
  title: { kind: "text", col: "d.title", label: "Title" },
  created_by: { kind: "user", col: "d.created_by", label: "Created By" },
  assigned_user: { kind: "user", col: "d.assigned_user_id", label: "Assignee" },
  created_date: { kind: "date", col: "d.created_at", label: "Created Date" },
  approved_date: { kind: "date", col: "d.approved_at", label: "Approved Date" },
  version_number: { kind: "number", col: "d.version_number", label: "Version Number" },
};

const SET_OPS = ["is", "is_any_of", "is_not", "is_blank", "is_not_blank"] as const;
const TEXT_OPS = [...SET_OPS, "contains"] as const;
const NUMBER_OPS = ["eq", "gt", "lt", "between"] as const;
const DATE_OPS = [
  "last_n_days",
  "next_n_days",
  "not_last_n_days",
  "before",
  "after",
  "between",
  "today",
  "this_week",
  "this_month",
] as const;

export const OPS_BY_KIND: Record<FilterKind, readonly string[]> = {
  picklist: SET_OPS,
  user: SET_OPS,
  text: TEXT_OPS,
  number: NUMBER_OPS,
  date: DATE_OPS,
};

export interface InsightsFilter {
  field: string;
  op: string;
  values: Array<string | number>;
}

export class FilterError extends Error {}

const MAX_FILTERS = 20;
const MAX_VALUES = 100;

// --- timezone helpers ------------------------------------------------------

function tzOffsetMs(tz: string, at: Date): number {
  // Offset between the wall-clock in `tz` and UTC at instant `at`.
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(at)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! === 24 ? 0 : p.hour!, p.minute!, p.second!);
  return asUtc - at.getTime();
}

function localDateParts(tz: string, at: Date): { y: number; m: number; d: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  });
  let y = 0, m = 0, d = 0, weekday = 0;
  const WD: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  for (const part of fmt.formatToParts(at)) {
    if (part.type === "year") y = Number(part.value);
    else if (part.type === "month") m = Number(part.value);
    else if (part.type === "day") d = Number(part.value);
    else if (part.type === "weekday") weekday = WD[part.value] ?? 0;
  }
  return { y, m, d, weekday };
}

/** UTC instant of local midnight (start of the given local calendar day) in tz. */
function localMidnightUtc(tz: string, y: number, m: number, d: number): Date {
  const guess = new Date(Date.UTC(y, m - 1, d));
  // Two-pass correction handles DST edges to the minute.
  let t = guess.getTime() - tzOffsetMs(tz, guess);
  t = guess.getTime() - tzOffsetMs(tz, new Date(t));
  return new Date(t);
}

function toSqlUtc(dt: Date): string {
  return dt.toISOString().slice(0, 19).replace("T", " ");
}

function addDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function parseIsoDay(v: unknown): { y: number; m: number; d: number } {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new FilterError(`Invalid date value "${String(v)}" — expected YYYY-MM-DD.`);
  }
  const [y, m, d] = v.split("-").map(Number);
  return { y: y!, m: m!, d: d! };
}

/**
 * Resolve a date operator to an inclusive [fromUtc, toUtc) range (either side
 * may be null for open-ended), computed in the user's timezone.
 */
function dateRange(
  op: string,
  values: Array<string | number>,
  tz: string,
  now: Date,
): { from: string | null; to: string | null; negate: boolean } {
  const today = localDateParts(tz, now);
  const startOf = (p: { y: number; m: number; d: number }) => toSqlUtc(localMidnightUtc(tz, p.y, p.m, p.d));
  const nDays = (): number => {
    const n = Number(values[0]);
    if (!Number.isInteger(n) || n < 1 || n > 3650) throw new FilterError("N days must be an integer between 1 and 3650.");
    return n;
  };
  switch (op) {
    case "last_n_days": {
      const n = nDays();
      return { from: startOf(addDays(today.y, today.m, today.d, -(n - 1))), to: startOf(addDays(today.y, today.m, today.d, 1)), negate: false };
    }
    case "not_last_n_days": {
      const n = nDays();
      return { from: startOf(addDays(today.y, today.m, today.d, -(n - 1))), to: startOf(addDays(today.y, today.m, today.d, 1)), negate: true };
    }
    case "next_n_days": {
      const n = nDays();
      return { from: startOf(today), to: startOf(addDays(today.y, today.m, today.d, n + 1)), negate: false };
    }
    case "before":
      return { from: null, to: startOf(parseIsoDay(values[0])), negate: false };
    case "after": {
      const p = parseIsoDay(values[0]);
      return { from: startOf(addDays(p.y, p.m, p.d, 1)), to: null, negate: false };
    }
    case "between": {
      const a = parseIsoDay(values[0]);
      const b = parseIsoDay(values[1]);
      return { from: startOf(a), to: startOf(addDays(b.y, b.m, b.d, 1)), negate: false };
    }
    case "today":
      return { from: startOf(today), to: startOf(addDays(today.y, today.m, today.d, 1)), negate: false };
    case "this_week": {
      const monday = addDays(today.y, today.m, today.d, -today.weekday);
      return { from: startOf(monday), to: startOf(addDays(monday.y, monday.m, monday.d, 7)), negate: false };
    }
    case "this_month": {
      const first = { y: today.y, m: today.m, d: 1 };
      const nextFirst = today.m === 12 ? { y: today.y + 1, m: 1, d: 1 } : { y: today.y, m: today.m + 1, d: 1 };
      return { from: startOf(first), to: startOf(nextFirst), negate: false };
    }
    default:
      throw new FilterError(`Unsupported date operator "${op}".`);
  }
}

// --- compiler ---------------------------------------------------------------

export function parseFiltersParam(raw: unknown): InsightsFilter[] {
  if (raw == null || raw === "") return [];
  if (typeof raw !== "string") throw new FilterError("filters must be a JSON string.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FilterError("filters is not valid JSON.");
  }
  if (!Array.isArray(parsed)) throw new FilterError("filters must be a JSON array.");
  if (parsed.length > MAX_FILTERS) throw new FilterError(`At most ${MAX_FILTERS} filters are allowed.`);
  return parsed.map((f) => {
    if (typeof f !== "object" || f === null) throw new FilterError("Each filter must be an object.");
    const { field, op, values } = f as Record<string, unknown>;
    if (typeof field !== "string" || typeof op !== "string") throw new FilterError("Each filter needs a field and an op.");
    const vals = Array.isArray(values) ? values : [];
    if (vals.length > MAX_VALUES) throw new FilterError(`At most ${MAX_VALUES} values per filter.`);
    for (const v of vals) {
      if (typeof v !== "string" && typeof v !== "number") throw new FilterError("Filter values must be strings or numbers.");
    }
    return { field, op, values: vals as Array<string | number> };
  });
}

export function compileFilters(
  filters: InsightsFilter[],
  ctx: { currentUserId: number; timezone: string; now?: Date },
): { sql: string; params: Array<string | number> } {
  if (filters.length === 0) return { sql: "1=1", params: [] };
  const now = ctx.now ?? new Date();
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  for (const f of filters) {
    const def = FILTER_FIELDS[f.field];
    if (!def) throw new FilterError(`Unknown filter field "${f.field}".`);
    if (!OPS_BY_KIND[def.kind].includes(f.op)) {
      throw new FilterError(`Operator "${f.op}" is not valid for field "${f.field}".`);
    }
    const col = def.col;

    // Run-time token: "@current_user" on user fields resolves at execution.
    const values =
      def.kind === "user"
        ? f.values.map((v) => (v === "@current_user" ? ctx.currentUserId : v))
        : def.normalise && f.op !== "contains"
          ? f.values.map(def.normalise)
          : f.values;

    if (def.kind === "date") {
      const r = dateRange(f.op, values, ctx.timezone, now);
      const parts: string[] = [];
      if (r.from) { parts.push(`${col} >= ?`); params.push(r.from); }
      if (r.to) { parts.push(`${col} < ?`); params.push(r.to); }
      const range = parts.length ? `(${col} IS NOT NULL AND ${parts.join(" AND ")})` : "1=1";
      clauses.push(r.negate ? `NOT ${range}` : range);
      continue;
    }

    if (def.kind === "number") {
      const nums = values.map((v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new FilterError(`"${String(v)}" is not a number.`);
        return n;
      });
      if (f.op === "between") {
        if (nums.length < 2) throw new FilterError("between needs two values.");
        clauses.push(`(${col} >= ? AND ${col} <= ?)`);
        params.push(nums[0]!, nums[1]!);
      } else {
        if (nums.length < 1) throw new FilterError(`${f.op} needs a value.`);
        const cmp = f.op === "eq" ? "=" : f.op === "gt" ? ">" : "<";
        clauses.push(`(${col} ${cmp} ?)`);
        params.push(nums[0]!);
      }
      continue;
    }

    // picklist / user / text set operators
    switch (f.op) {
      case "is":
        if (values.length < 1) throw new FilterError(`"is" needs a value for "${f.field}".`);
        clauses.push(`(${col} = ?)`);
        params.push(values[0]!);
        break;
      case "is_any_of":
        if (values.length < 1) throw new FilterError(`"is any of" needs at least one value for "${f.field}".`);
        clauses.push(`(${col} IN (${values.map(() => "?").join(",")}))`);
        params.push(...values);
        break;
      case "is_not":
        if (values.length < 1) throw new FilterError(`"is not" needs a value for "${f.field}".`);
        clauses.push(`(${col} IS NULL OR ${col} != ?)`);
        params.push(values[0]!);
        break;
      case "contains":
        if (typeof values[0] !== "string" || values[0].length === 0) {
          throw new FilterError(`"contains" needs a text value for "${f.field}".`);
        }
        // NOTE: '!' as the LIKE escape char — tenantDb's SQL parser cannot
        // parse a backslash inside a single-quoted literal (ESCAPE '\').
        clauses.push(`(${col} LIKE ? ESCAPE '!')`);
        params.push(`%${values[0].replace(/[!%_]/g, (c) => `!${c}`)}%`);
        break;
      case "is_blank":
        clauses.push(`(${col} IS NULL OR ${col} = '')`);
        break;
      case "is_not_blank":
        clauses.push(`(${col} IS NOT NULL AND ${col} != '')`);
        break;
      default:
        throw new FilterError(`Unsupported operator "${f.op}".`);
    }
  }

  return { sql: clauses.join(" AND "), params };
}
