/**
 * CRUD for saved reports (pg-migrations/082_saved_reports.sql) — Roadmap #69.
 *
 * Its own module rather than an addition to services/reportBuilder.ts, for the
 * same reason services/documentSavedSearch.ts is separate from
 * services/documentSearch.ts: the RUNNER builds SQL and therefore has to work
 * against the raw `Db` with hand-written tenant predicates, while these five
 * statements are ordinary parameterised CRUD and go through the `TenantDb`
 * wrapper, which injects tenant scoping automatically. Keeping the two
 * conventions in separate files means nobody has to remember which half of a
 * file they are editing — and the half where a mistake leaks data is the small
 * one.
 *
 * -------------------------------------------------------------------------
 * SHARING: VISIBLE AND RUNNABLE, NOT EDITABLE
 * -------------------------------------------------------------------------
 * `is_shared = true` lets every user in the tenant SEE the report in their list
 * and RUN it. It does NOT let them change it. The author (or a tenant admin,
 * who can already administer everything else in the tenant) is the only one who
 * can rename it, re-point its fields, or delete it.
 *
 * CMS-303: a PRIVATE report is invisible to everyone but its author, tenant
 * admins included, for every verb (view, run, export, update, share, delete,
 * schedule): the same not_found a missing id gets, so neither its existence
 * nor its contents leak, and nobody can publish it by flipping is_shared.
 *
 * That asymmetry is the point. A shared report is something colleagues cite —
 * "the numbers from the Q3 approvals report" — and a definition anyone could
 * silently re-point at a different filter set is a definition nobody can cite.
 * Read-only sharing is also the reversible choice: widening it later is a
 * migration-free change, while taking edit rights away from people who have
 * been using them is not.
 *
 * Running a shared report applies the RUNNER's own document visibility (see
 * services/reportBuilder.ts), so sharing a report never shares access to a
 * document. Two people running the same shared report can legitimately get
 * different rows, and that is the property that makes sharing safe at all.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  normaliseDefinition,
  type ReportDefinition,
  type ReportEntity,
} from "./reportBuilder.js";

export const MAX_REPORT_NAME_LENGTH = 120;
export const MAX_SAVED_REPORTS_PER_USER = 200;

export interface SavedReportRow {
  id: number;
  name: string;
  entity: ReportEntity;
  fields: string[];
  filters: ReportDefinition["filters"];
  group_by: string | null;
  sort: ReportDefinition["sort"];
  is_shared: boolean;
  created_by: number;
  created_by_name: string | null;
  created_at: string;
  /** True when the requesting user may edit or delete this one. */
  can_edit: boolean;
}

export class SavedReportError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "SavedReportError";
  }
}

export function normaliseReportName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new SavedReportError("name_required", "A name is required.");
  if (name.length > MAX_REPORT_NAME_LENGTH) {
    throw new SavedReportError(
      "name_too_long",
      `A name may be at most ${MAX_REPORT_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

interface DbRow {
  id: number;
  name: string;
  entity: string;
  fields: unknown;
  filters: unknown;
  group_by: string | null;
  sort: unknown;
  is_shared: boolean;
  created_by: number;
  created_by_name: string | null;
  created_at: string;
}

function parseJson(v: unknown): unknown {
  // pg hands a jsonb column back already parsed; tolerate a text round-trip.
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return []; }
}

/**
 * Turn a stored row into the API shape, re-validating the definition.
 *
 * The re-validation is deliberate and is the second half of the defence
 * described in services/reportBuilder.ts's header: a row can outlive the build
 * that wrote it. A row whose definition no longer validates (a field removed
 * from the allowlist, say) is surfaced with its stored parts intact so the
 * owner can see and fix it — the RUNNER is where an invalid definition is
 * refused, not the list.
 */
function toRow(r: DbRow, userId: number, isTenantAdmin: boolean): SavedReportRow {
  return {
    id: r.id,
    name: r.name,
    entity: r.entity as ReportEntity,
    fields: (parseJson(r.fields) as string[]) ?? [],
    filters: (parseJson(r.filters) as ReportDefinition["filters"]) ?? [],
    group_by: r.group_by,
    sort: (parseJson(r.sort) as ReportDefinition["sort"]) ?? [],
    is_shared: r.is_shared === true,
    created_by: r.created_by,
    created_by_name: r.created_by_name,
    created_at: r.created_at,
    can_edit: r.created_by === userId || isTenantAdmin,
  };
}

const SELECT_COLS = `r.id, r.name, r.entity, r.fields, r.filters, r.group_by, r.sort,
                     r.is_shared, r.created_by, r.created_at,
                     (SELECT u.name FROM users u WHERE u.id = r.created_by) AS created_by_name`;

/**
 * Everything this user may see: their own reports, plus the tenant's shared
 * ones.
 *
 * The OR is parenthesised because tenantDb appends `AND r.tenant_id = N` to the
 * top level of the WHERE clause; AND binds tighter than OR, so an
 * unparenthesised version would leave the first branch unscoped. Same hazard,
 * same fix as buildVisibilityPredicate documents.
 */
export async function listSavedReports(
  tdb: TenantDb,
  userId: number,
  isTenantAdmin: boolean,
): Promise<SavedReportRow[]> {
  const rows = await tdb.all<DbRow>(
    `SELECT ${SELECT_COLS}
       FROM saved_reports r
      WHERE (r.created_by = ? OR r.is_shared = true)
      ORDER BY r.name`,
    [userId],
  );
  return rows.map((r) => toRow(r, userId, isTenantAdmin));
}

/**
 * One report, if this user may see it.
 *
 * Returns undefined both for "no such report" and for "someone else's private
 * report", which is also the right answer: the caller turns either into a 404,
 * and that reveals nothing about whose report an id might be.
 */
export async function getSavedReport(
  tdb: TenantDb,
  userId: number,
  isTenantAdmin: boolean,
  id: number,
): Promise<SavedReportRow | undefined> {
  const row = await tdb.get<DbRow>(
    `SELECT ${SELECT_COLS}
       FROM saved_reports r
      WHERE r.id = ? AND (r.created_by = ? OR r.is_shared = true)`,
    [id, userId],
  );
  return row ? toRow(row, userId, isTenantAdmin) : undefined;
}

/** The definition to hand runReport, for a report this user may run. */
export function definitionOf(row: SavedReportRow): ReportDefinition {
  return normaliseDefinition({
    entity: row.entity,
    fields: row.fields,
    filters: row.filters,
    groupBy: row.group_by,
    sort: row.sort,
  });
}

export async function createSavedReport(
  tdb: TenantDb,
  userId: number,
  name: string,
  definitionRaw: unknown,
  isShared: boolean,
): Promise<SavedReportRow> {
  // Validated BEFORE the row exists: a saved report that cannot be run is not
  // worth persisting, and refusing at save time is where the user can still see
  // which field they picked.
  const def = normaliseDefinition(definitionRaw);

  const clash = await tdb.get<{ id: number }>(
    "SELECT id FROM saved_reports WHERE created_by = ? AND name = ?",
    [userId, name],
  );
  if (clash) {
    throw new SavedReportError(
      "name_taken",
      `You already have a report called "${name}". Rename it, or edit the existing one.`,
    );
  }
  const count = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM saved_reports WHERE created_by = ?",
    [userId],
  );
  if (Number(count?.n ?? 0) >= MAX_SAVED_REPORTS_PER_USER) {
    throw new SavedReportError(
      "too_many_reports",
      `You can keep at most ${MAX_SAVED_REPORTS_PER_USER} saved reports. Delete one first.`,
    );
  }

  const res = await tdb.run(
    `INSERT INTO saved_reports (name, created_by, entity, fields, filters, group_by, sort, is_shared)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      name, userId, def.entity,
      JSON.stringify(def.fields), JSON.stringify(def.filters),
      def.groupBy, JSON.stringify(def.sort), isShared,
    ],
  );
  const created = await getSavedReport(tdb, userId, false, Number(res.lastInsertRowid));
  if (!created) throw new Error("saved report could not be read back");
  return created;
}

/**
 * A report row for a write, if this user may see it (own, or shared). Someone
 * else's private report is a not_found exactly like a missing id (CMS-303).
 */
async function getVisibleForWrite(tdb: TenantDb, userId: number, id: number): Promise<DbRow> {
  const row = await tdb.get<DbRow>(
    `SELECT ${SELECT_COLS} FROM saved_reports r
      WHERE r.id = ? AND (r.created_by = ? OR r.is_shared = true)`,
    [id, userId],
  );
  if (!row) throw new SavedReportError("not_found", "No such report.");
  return row;
}

/**
 * Update a report the caller owns (or, for a tenant admin, a SHARED report).
 *
 * A visible report someone else owns is a 403 (they saw it in their list); an
 * invisible one (missing, or someone else's private one) is a 404.
 */
export async function updateSavedReport(
  tdb: TenantDb,
  userId: number,
  isTenantAdmin: boolean,
  id: number,
  patch: { name?: unknown; definition?: unknown; isShared?: unknown },
): Promise<SavedReportRow> {
  const existing = await getVisibleForWrite(tdb, userId, id);
  if (existing.created_by !== userId && !isTenantAdmin) {
    throw new SavedReportError("forbidden", "Only the report's author can change it.");
  }

  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.name !== undefined) {
    const name = normaliseReportName(patch.name);
    if (name !== existing.name) {
      const clash = await tdb.get<{ id: number }>(
        "SELECT id FROM saved_reports WHERE created_by = ? AND name = ? AND id <> ?",
        [existing.created_by, name, id],
      );
      if (clash) {
        throw new SavedReportError("name_taken", `A report called "${name}" already exists.`);
      }
    }
    sets.push("name = ?");
    params.push(name);
  }
  if (patch.definition !== undefined) {
    const def = normaliseDefinition(patch.definition);
    sets.push("entity = ?", "fields = ?", "filters = ?", "group_by = ?", "sort = ?");
    params.push(
      def.entity, JSON.stringify(def.fields), JSON.stringify(def.filters),
      def.groupBy, JSON.stringify(def.sort),
    );
  }
  if (patch.isShared !== undefined) {
    sets.push("is_shared = ?");
    params.push(patch.isShared === true || patch.isShared === "true");
  }
  if (sets.length === 0) throw new SavedReportError("nothing_to_update", "No changes supplied.");

  await tdb.run(`UPDATE saved_reports SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);

  // Read back as the OWNER, so an admin who has just unshared somebody else's
  // report still gets the row rather than the "(not yours, not shared)" miss.
  const updated = await getSavedReport(tdb, existing.created_by, isTenantAdmin, id);
  if (!updated) throw new Error("saved report could not be read back");
  return { ...updated, can_edit: existing.created_by === userId || isTenantAdmin };
}

/** Delete a report the caller owns (or a shared one, for a tenant admin). */
export async function deleteSavedReport(
  tdb: TenantDb,
  userId: number,
  isTenantAdmin: boolean,
  id: number,
): Promise<void> {
  const existing = await getVisibleForWrite(tdb, userId, id);
  if (existing.created_by !== userId && !isTenantAdmin) {
    throw new SavedReportError("forbidden", "Only the report's author can delete it.");
  }
  await tdb.run("DELETE FROM saved_reports WHERE id = ?", [id]);
}
