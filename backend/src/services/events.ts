/**
 * Events management — Roadmap #103.
 *
 * "Content for congresses, advisory boards. Event-specific lifecycle."
 *
 * An event is a container for the bundle of material authored to one date and
 * one venue. See pg-migrations/088_events.sql for why this is a new table
 * rather than a binder or a review meeting, and for why "event-specific
 * lifecycle" deliberately does NOT mean a second approval workflow.
 *
 * ---------------------------------------------------------------------------
 * What this module does NOT do
 * ---------------------------------------------------------------------------
 * It contains no state-transition logic and decides nothing about a document.
 * Linking a document to an event does not move it, approve it, or change what
 * it has to satisfy. The event's own `status` describes the EVENT — planned,
 * active, completed, cancelled — and is unrelated to the approval status of
 * anything on it. `listEventContent` reports each document's approval readiness
 * as a READ over the existing stages.issues_approval_code flag (the same fact
 * services/distribution.ts's eligibility SQL reads), because "is all of it
 * approved yet?" is the question an event bundle exists to answer — but it is
 * a report, not a gate.
 *
 * ---------------------------------------------------------------------------
 * Visibility
 * ---------------------------------------------------------------------------
 * An event's content list is not a grant. Adding a document must not make it
 * readable, and reading a list must not surface a document the caller could not
 * have opened directly. Both directions go through the existing `canRead`,
 * exactly as services/reviewMeeting.ts and services/documentBinder.ts do — the
 * house rule for every "collection of documents" surface in this codebase.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { resolveEffectiveRoles } from "./delegation.js";
import { canRead, type DocumentRow } from "./document.js";

export const MAX_EVENT_NAME = 200;
export const MAX_EVENT_LOCATION = 200;
export const MAX_EVENT_ROLE = 100;
/** Matches MAX_AGENDA_DOCUMENTS in reviewMeeting.ts — the same order of bundle. */
export const MAX_EVENT_DOCUMENTS = 500;

/** Kept in lockstep with the events_type_check constraint in migration 088. */
export const EVENT_TYPES = [
  "congress",
  "advisory_board",
  "symposium",
  "speaker_program",
  "internal_meeting",
  "other",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Kept in lockstep with the events_status_check constraint in migration 088. */
export const EVENT_STATUSES = ["planned", "active", "completed", "cancelled"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export interface EventRow {
  id: number;
  name: string;
  event_type: EventType;
  start_date: string;
  end_date: string | null;
  location: string | null;
  status: EventStatus;
  description: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
  /** Present on list responses. Counts ALL links, before visibility filtering. */
  document_count?: number;
}

export interface EventDocumentRow {
  id: number;
  document_id: number;
  document_number: string;
  title: string;
  role: string | null;
  current_stage_id: number;
  current_stage_name: string | null;
  /** 1 when the document's current stage issues an approval code. */
  is_approved: number;
  expires_at: string | null;
  added_by: number;
  added_at: string;
}

export type EventErrorCode =
  | "name_required"
  | "name_too_long"
  | "invalid_event_type"
  | "invalid_status"
  | "invalid_start_date"
  | "invalid_end_date"
  | "end_before_start"
  | "location_too_long"
  | "role_too_long"
  | "duplicate_name"
  | "event_not_found"
  | "document_not_found"
  | "document_not_readable"
  | "event_full";

export class EventError extends Error {
  constructor(public readonly code: EventErrorCode, message?: string) {
    super(message ?? code);
    this.name = "EventError";
  }
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

function normaliseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new EventError("name_required");
  if (name.length > MAX_EVENT_NAME) throw new EventError("name_too_long");
  return name;
}

function normaliseType(raw: unknown): EventType {
  if (typeof raw !== "string" || !EVENT_TYPES.includes(raw as EventType)) {
    throw new EventError(
      "invalid_event_type",
      `event_type must be one of: ${EVENT_TYPES.join(", ")}`,
    );
  }
  return raw as EventType;
}

function normaliseStatus(raw: unknown): EventStatus {
  if (typeof raw !== "string" || !EVENT_STATUSES.includes(raw as EventStatus)) {
    throw new EventError("invalid_status", `status must be one of: ${EVENT_STATUSES.join(", ")}`);
  }
  return raw as EventStatus;
}

/**
 * Dates are stored as `date`, so the accepted form is a plain YYYY-MM-DD.
 *
 * Deliberately strict rather than passing the string to `new Date()`: a
 * congress runs on days in its own city, so an instant would force a timezone
 * decision the business fact does not contain, and accepting an ISO timestamp
 * here would silently shift the date by one in half the world.
 */
function normaliseDate(raw: unknown, code: "invalid_start_date" | "invalid_end_date"): string {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    throw new EventError(code, "dates must be given as YYYY-MM-DD");
  }
  const value = raw.trim();
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new EventError(code, "dates must be a real calendar date");
  }
  return value;
}

function normaliseOptionalDate(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  return normaliseDate(raw, "invalid_end_date");
}

function normaliseOptionalText(
  raw: unknown,
  max: number,
  code: "location_too_long" | "role_too_long",
): string | null {
  if (raw == null || raw === "") return null;
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  if (text.length > max) throw new EventError(code);
  return text;
}

// ---------------------------------------------------------------------------
// Events CRUD
// ---------------------------------------------------------------------------

const EVENT_COLS = `
  id, name, event_type, to_char(start_date, 'YYYY-MM-DD') AS start_date,
  to_char(end_date, 'YYYY-MM-DD') AS end_date,
  location, status, description, created_by, created_at, updated_at
`;

export interface ListEventsFilter {
  status?: string;
  eventType?: string;
  search?: string;
}

export async function listEvents(
  tdb: TenantDb,
  filter: ListEventsFilter = {},
): Promise<EventRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) { where.push("e.status = ?"); params.push(filter.status); }
  if (filter.eventType) { where.push("e.event_type = ?"); params.push(filter.eventType); }
  if (filter.search) {
    where.push("(e.name ILIKE ? OR e.location ILIKE ?)");
    params.push(`%${filter.search}%`, `%${filter.search}%`);
  }
  return tdb.all<EventRow>(
    `SELECT e.id, e.name, e.event_type,
            to_char(e.start_date, 'YYYY-MM-DD') AS start_date,
            to_char(e.end_date, 'YYYY-MM-DD') AS end_date,
            e.location, e.status, e.description, e.created_by, e.created_at, e.updated_at,
            (SELECT COUNT(*) FROM event_documents ed WHERE ed.event_id = e.id) AS document_count
       FROM events e
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY e.start_date DESC, e.id DESC`,
    params,
  );
}

export async function getEvent(tdb: TenantDb, id: number): Promise<EventRow | null> {
  const row = await tdb.get<EventRow>(
    `SELECT ${EVENT_COLS} FROM events WHERE id = ?`, [id],
  );
  return row ?? null;
}

export interface CreateEventInput {
  name: unknown;
  event_type: unknown;
  start_date: unknown;
  end_date?: unknown;
  location?: unknown;
  status?: unknown;
  description?: unknown;
  createdBy: number;
}

export async function createEvent(tdb: TenantDb, input: CreateEventInput): Promise<EventRow> {
  const name = normaliseName(input.name);
  const eventType = normaliseType(input.event_type);
  const startDate = normaliseDate(input.start_date, "invalid_start_date");
  const endDate = normaliseOptionalDate(input.end_date);
  if (endDate !== null && endDate < startDate) throw new EventError("end_before_start");
  const location = normaliseOptionalText(input.location, MAX_EVENT_LOCATION, "location_too_long");
  const status = input.status === undefined ? "planned" : normaliseStatus(input.status);
  const description = typeof input.description === "string" ? input.description : null;

  // Checked before the insert so the caller gets `duplicate_name` rather than a
  // raw constraint violation, matching how textAssets.ts handles its own
  // UNIQUE(tenant_id, name).
  const clash = await tdb.get<{ id: number }>("SELECT id FROM events WHERE name = ?", [name]);
  if (clash) throw new EventError("duplicate_name", `An event named "${name}" already exists.`);

  const id = Number((await tdb.run(
    `INSERT INTO events (name, event_type, start_date, end_date, location, status, description, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [name, eventType, startDate, endDate, location, status, description, input.createdBy],
  )).lastInsertRowid);
  return (await getEvent(tdb, id))!;
}

export interface UpdateEventPatch {
  name?: unknown;
  event_type?: unknown;
  start_date?: unknown;
  end_date?: unknown;
  location?: unknown;
  status?: unknown;
  description?: unknown;
}

/**
 * Partial update. Undefined fields are left alone, so a status-only save from
 * the event screen cannot blank the location — the same contract
 * reviewMeeting.ts's updateMeeting offers.
 */
export async function updateEvent(
  tdb: TenantDb,
  id: number,
  patch: UpdateEventPatch,
): Promise<EventRow> {
  const existing = await getEvent(tdb, id);
  if (!existing) throw new EventError("event_not_found");

  const name = patch.name !== undefined ? normaliseName(patch.name) : existing.name;
  const eventType = patch.event_type !== undefined
    ? normaliseType(patch.event_type) : existing.event_type;
  const startDate = patch.start_date !== undefined
    ? normaliseDate(patch.start_date, "invalid_start_date") : existing.start_date;
  const endDate = patch.end_date !== undefined
    ? normaliseOptionalDate(patch.end_date) : existing.end_date;
  // Re-checked against the RESOLVED pair, not just the supplied one: moving the
  // start date past an untouched end date is the way this constraint actually
  // gets violated in practice.
  if (endDate !== null && endDate < startDate) throw new EventError("end_before_start");
  const location = patch.location !== undefined
    ? normaliseOptionalText(patch.location, MAX_EVENT_LOCATION, "location_too_long")
    : existing.location;
  const status = patch.status !== undefined ? normaliseStatus(patch.status) : existing.status;
  const description = patch.description !== undefined
    ? (typeof patch.description === "string" ? patch.description : null)
    : existing.description;

  if (name !== existing.name) {
    const clash = await tdb.get<{ id: number }>(
      "SELECT id FROM events WHERE name = ? AND id <> ?", [name, id],
    );
    if (clash) throw new EventError("duplicate_name", `An event named "${name}" already exists.`);
  }

  await tdb.run(
    `UPDATE events
        SET name = ?, event_type = ?, start_date = ?, end_date = ?, location = ?,
            status = ?, description = ?, updated_at = NOW()
      WHERE id = ?`,
    [name, eventType, startDate, endDate, location, status, description, id],
  );
  return (await getEvent(tdb, id))!;
}

/**
 * Delete an event and its content list.
 *
 * Unlike a binder — which refuses deletion while non-empty because it is a
 * filing location — an event is an occurrence, so a cancelled one takes its
 * bundle with it. The DOCUMENTS are untouched: they exist in the library on
 * their own terms, and their approval history lives in document_transitions,
 * which this table has nothing to do with.
 */
export async function deleteEvent(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getEvent(tdb, id);
  if (!existing) throw new EventError("event_not_found");
  await tdb.run("DELETE FROM event_documents WHERE event_id = ?", [id]);
  await tdb.run("DELETE FROM events WHERE id = ?", [id]);
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

/**
 * The event's content bundle, FILTERED to what this caller may read.
 *
 * A planner scoped to one brand who opens a cross-brand congress sees the items
 * they could have opened directly and nothing else. Refusing the whole event
 * would make shared bundles unusable; showing everything would turn an event
 * into a way to enumerate the library. Same trade-off, same resolution, as
 * reviewMeeting.ts's listAgenda.
 *
 * is_approved is READ from stages.issues_approval_code — the same fact
 * services/distribution.ts's DISTRIBUTION_ELIGIBILITY_SQL reads — rather than
 * recomputed here, so "is the bundle ready" cannot drift from what the rest of
 * the system means by approved.
 */
export async function listEventContent(
  tdb: TenantDb,
  eventId: number,
  userId: number,
): Promise<EventDocumentRow[]> {
  const event = await getEvent(tdb, eventId);
  if (!event) throw new EventError("event_not_found");

  const rows = await tdb.all<EventDocumentRow>(
    `SELECT ed.id, ed.document_id, ed.role, ed.added_by, ed.added_at,
            d.document_number, d.title, d.current_stage_id, d.expires_at,
            (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name,
            (SELECT s.issues_approval_code FROM stages s WHERE s.id = d.current_stage_id)
              AS is_approved
       FROM event_documents ed
       JOIN documents d ON d.id = ed.document_id
      WHERE ed.event_id = ?
      ORDER BY ed.added_at ASC, ed.id ASC`,
    [eventId],
  );
  if (rows.length === 0) return [];

  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const visible: EventDocumentRow[] = [];
  for (const row of rows) {
    const doc = await tdb.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?", [row.document_id],
    );
    if (doc && await canRead(tdb, effectiveRoleIds, doc, userId)) visible.push(row);
  }
  return visible;
}

/**
 * Put a document on an event.
 *
 * Refuses a document the caller cannot read — an event bundle must not become a
 * way to hand someone a pointer to material they have no access to, nor a way
 * to enumerate ids by probing which ones are accepted. `document_not_found` and
 * `document_not_readable` are distinguished only because the caller genuinely
 * may read SOME documents; a document in another tenant is invisible to the
 * wrapper and so reports not_found, leaking nothing.
 */
export async function addDocumentToEvent(
  tdb: TenantDb,
  eventId: number,
  documentId: number,
  userId: number,
  role?: unknown,
): Promise<void> {
  const event = await getEvent(tdb, eventId);
  if (!event) throw new EventError("event_not_found");
  const normalisedRole = normaliseOptionalText(role, MAX_EVENT_ROLE, "role_too_long");

  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new EventError("document_not_found");

  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new EventError("document_not_readable");
  }

  const count = await tdb.get<{ n: string }>(
    "SELECT COUNT(*) AS n FROM event_documents WHERE event_id = ?", [eventId],
  );
  if (Number(count?.n ?? 0) >= MAX_EVENT_DOCUMENTS) throw new EventError("event_full");

  // UNIQUE(event_id, document_id) makes a repeat add a no-op rather than a
  // second entry, without a read-then-write race. A repeat WITH a new role
  // updates the role, which is what "re-add as the booth panel" means.
  await tdb.run(
    `INSERT INTO event_documents (event_id, document_id, role, added_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (event_id, document_id) DO UPDATE SET role = COALESCE(excluded.role, event_documents.role)`,
    [eventId, documentId, normalisedRole, userId],
  );
}

/**
 * Take a document off an event.
 *
 * Gated on readability for the same reason adding is: a caller who cannot see a
 * document should not be able to discover it is on an event by removing it and
 * observing whether anything happened.
 */
export async function removeDocumentFromEvent(
  tdb: TenantDb,
  eventId: number,
  documentId: number,
  userId: number,
): Promise<void> {
  const event = await getEvent(tdb, eventId);
  if (!event) throw new EventError("event_not_found");

  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new EventError("document_not_found");

  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new EventError("document_not_readable");
  }

  await tdb.run(
    "DELETE FROM event_documents WHERE event_id = ? AND document_id = ?",
    [eventId, documentId],
  );
}

/**
 * The events a document is going to — for its detail page.
 *
 * Deliberately does not re-apply canRead: the caller has already opened the
 * document, and an event's name and dates say nothing about any OTHER document
 * on it. Same reasoning as documentCopy.ts's listCopiesOf.
 */
export async function listEventsForDocument(
  tdb: TenantDb,
  documentId: number,
): Promise<Array<Pick<EventRow, "id" | "name" | "event_type" | "start_date" | "end_date" | "status"> & { role: string | null }>> {
  return tdb.all(
    `SELECT e.id, e.name, e.event_type,
            to_char(e.start_date, 'YYYY-MM-DD') AS start_date,
            to_char(e.end_date, 'YYYY-MM-DD') AS end_date,
            e.status, ed.role
       FROM event_documents ed
       JOIN events e ON e.id = ed.event_id
      WHERE ed.document_id = ?
      ORDER BY e.start_date DESC, e.id DESC`,
    [documentId],
  );
}

/**
 * Readiness summary for one event: how much of the bundle has cleared MLR.
 *
 * A REPORT, not a gate — nothing in this module refuses anything on the basis
 * of it. It is the answer to the question an event bundle exists to make
 * askable ("are we ready for ESC 2027?"), which today needs somebody to open
 * every document in turn.
 *
 * Filtered to what the caller may read, for the same reason listEventContent
 * is: a count that included invisible documents would leak their existence.
 */
export async function getEventReadiness(
  tdb: TenantDb,
  eventId: number,
  userId: number,
): Promise<{ total: number; approved: number; pending: number }> {
  const content = await listEventContent(tdb, eventId, userId);
  const approved = content.filter((c) => Number(c.is_approved) === 1).length;
  return { total: content.length, approved, pending: content.length - approved };
}

