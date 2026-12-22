/**
 * Saved filter sets for the document full-text / faceted search
 * (pg-migrations/064_document_saved_searches.sql).
 *
 * Its own small module rather than an addition to services/documentSearch.ts:
 * that file runs its query through the RAW `Db` with hand-written `tenant_id`
 * predicates, because the tenantDb SQL-rewriting parser cannot read Postgres
 * full-text syntax. These three statements have no tsvector and no ::jsonb
 * cast, so they go through the ordinary `TenantDb` wrapper and get tenant
 * scoping injected automatically — the normal path, and the safer one. Keeping
 * the two conventions in separate files means nobody has to remember which
 * half of a file they are editing.
 *
 * OWNERSHIP. A saved search is private to the user who saved it. Every
 * statement below filters on `user_id` as well as the tenant scope the wrapper
 * adds, so there is no code path — not even one handed a guessed id — that can
 * read, overwrite or delete another user's row. Delete reports how many rows it
 * removed so the route can answer 404 rather than a misleading 204 when the id
 * belongs to somebody else.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import type { DocumentSearchFilters } from "./documentSearch.js";

export const MAX_SAVED_SEARCH_NAME_LENGTH = 100;
/** Per user, per tenant. Enough for real use, low enough to bound the list. */
export const MAX_SAVED_SEARCHES_PER_USER = 100;

export interface DocumentSavedSearchRow {
  id: number;
  name: string;
  filters: DocumentSearchFilters;
  created_at: string;
}

export class SavedSearchValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "SavedSearchValidationError";
  }
}

/**
 * Normalise an incoming `filters` body into the DocumentSearchFilters shape.
 *
 * Whitelisted rather than stored as given: the value is read back later and fed
 * straight into the search request, so anything not part of the filter
 * vocabulary has no business being persisted. Paging is deliberately dropped —
 * "page 3" is not part of what a saved search means, and restoring it would
 * land the user on an empty page whenever the result set had shrunk.
 */
export function normaliseFilters(raw: unknown): DocumentSearchFilters {
  const src = (raw && typeof raw === "object" && !Array.isArray(raw))
    ? raw as Record<string, unknown>
    : {};

  const strings = (v: unknown): string[] =>
    Array.isArray(v)
      ? Array.from(new Set(v.map((x) => String(x).trim()).filter((s) => s !== ""))).slice(0, 100)
      : [];
  const ints = (v: unknown): number[] =>
    Array.isArray(v)
      ? Array.from(new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))).slice(0, 100)
      : [];

  const q = typeof src.q === "string" ? src.q.trim().slice(0, 500) : "";
  return {
    q,
    statuses: strings(src.statuses),
    contentTypes: strings(src.contentTypes),
    brandIds: ints(src.brandIds),
    therapyIds: ints(src.therapyIds),
    countries: strings(src.countries),
  };
}

export function normaliseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) {
    throw new SavedSearchValidationError("name_required", "A name is required.");
  }
  if (name.length > MAX_SAVED_SEARCH_NAME_LENGTH) {
    throw new SavedSearchValidationError(
      "name_too_long",
      `A name may be at most ${MAX_SAVED_SEARCH_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

/** This user's own saved searches, for this tenant. Never anyone else's. */
export async function listDocumentSavedSearches(
  tdb: TenantDb,
  userId: number,
): Promise<DocumentSavedSearchRow[]> {
  const rows = await tdb.all<{ id: number; name: string; filters: unknown; created_at: string }>(
    `SELECT id, name, filters, created_at
       FROM document_saved_searches
      WHERE user_id = ?
      ORDER BY name`,
    [userId],
  );
  // pg returns a jsonb column already parsed; be tolerant of a text round-trip.
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    filters: normaliseFilters(typeof r.filters === "string" ? safeParse(r.filters) : r.filters),
    created_at: r.created_at,
  }));
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return {}; }
}

/**
 * Save (or re-save) a named filter set for this user.
 *
 * Re-using a name UPDATES that filter set rather than creating a second row
 * with the same label — which is what a user re-saving "My EU promo queue"
 * means, and what the unique index in migration 064 enforces anyway.
 */
export async function createDocumentSavedSearch(
  tdb: TenantDb,
  userId: number,
  name: string,
  filters: DocumentSearchFilters,
): Promise<DocumentSavedSearchRow> {
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM document_saved_searches WHERE user_id = ? AND name = ?",
    [userId, name],
  );
  if (existing) {
    await tdb.run(
      "UPDATE document_saved_searches SET filters = ? WHERE id = ? AND user_id = ?",
      [JSON.stringify(filters), existing.id, userId],
    );
  } else {
    const count = await tdb.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM document_saved_searches WHERE user_id = ?",
      [userId],
    );
    if (Number(count?.n ?? 0) >= MAX_SAVED_SEARCHES_PER_USER) {
      throw new SavedSearchValidationError(
        "too_many_saved_searches",
        `You can keep at most ${MAX_SAVED_SEARCHES_PER_USER} saved searches. Delete one first.`,
      );
    }
    await tdb.run(
      "INSERT INTO document_saved_searches (user_id, name, filters) VALUES (?, ?, ?)",
      [userId, name, JSON.stringify(filters)],
    );
  }

  const row = await tdb.get<{ id: number; name: string; filters: unknown; created_at: string }>(
    "SELECT id, name, filters, created_at FROM document_saved_searches WHERE user_id = ? AND name = ?",
    [userId, name],
  );
  if (!row) throw new Error("saved search could not be read back");
  return {
    id: row.id,
    name: row.name,
    filters: normaliseFilters(typeof row.filters === "string" ? safeParse(row.filters) : row.filters),
    created_at: row.created_at,
  };
}

/**
 * Delete one of THIS user's saved searches.
 *
 * The `user_id` predicate is the whole security control: a row belonging to
 * another user matches nothing, so the caller gets the same "not found" answer
 * as for an id that does not exist — which is also the right answer, since it
 * reveals nothing about whether that id belongs to somebody.
 *
 * Returns the number of rows removed (0 or 1).
 */
export async function deleteDocumentSavedSearch(
  tdb: TenantDb,
  userId: number,
  id: number,
): Promise<number> {
  const res = await tdb.run(
    "DELETE FROM document_saved_searches WHERE id = ? AND user_id = ?",
    [id, userId],
  );
  return res.changes;
}
