/**
 * Review meetings / batch review — Roadmap #24.
 *
 * An MLR review committee meets on a schedule and works through a list of
 * materials. This models the AGENDA as a first-class object so the list, the
 * meeting notes and the resulting state change all happen in the system that
 * holds the evidence, rather than in a calendar invite and a spreadsheet.
 *
 * ---------------------------------------------------------------------------
 * What this module does NOT do
 * ---------------------------------------------------------------------------
 * It does not decide anything, and it contains no state-transition logic.
 *
 * `runBatchApproval` resolves the meeting's agenda to a list of document ids
 * and hands them to services/documentBulk.ts `bulkTransition` — UNCHANGED, and
 * with no wrapper around the per-row outcome. That function is the existing,
 * tested batch path, and it is itself a thin loop over the SAME
 * `performTransition` the single-document route calls, so role authorization,
 * the required-fields and required-attachments gates, Fair Balance validation,
 * e-signature capture and the hash-chained audit row all apply inside a meeting
 * exactly as they do outside one.
 *
 * A consequence worth stating, because it will look like a bug the first time
 * somebody sees it: a batch approval into a stage that requires an e-signature
 * FAILS for every document, and each failure comes back as a per-row entry in
 * `errors`. That is correct. A meeting cannot sign on a reviewer's behalf, and
 * the alternative — inventing a signing context because a batch is convenient —
 * would be a compliance defect, not a feature. bulkTransition's own header
 * makes the same point.
 *
 * Per-row independence comes from bulkTransition too: one bad document does not
 * abort the rest, and the caller gets `succeeded_ids` plus a typed error per
 * failure.
 *
 * ---------------------------------------------------------------------------
 * Visibility
 * ---------------------------------------------------------------------------
 * A meeting agenda is not a grant. Adding a document to an agenda must not make
 * it readable, and reading an agenda must not surface a document the caller
 * could not have opened directly — the same rule binders follow. Both
 * directions are enforced here through the existing canRead, and both are
 * tested.
 */

import { withTransaction, type Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { resolveEffectiveRoles } from "./delegation.js";
import {
  canRead,
  captureEsignature,
  listAvailableTransitions,
  performTransitionTx,
  type DocumentRow,
  type SigningContext,
  type StageRow,
} from "./document.js";
import { bulkTransition, describeTransitionError, type BulkResult } from "./documentBulk.js";

export const MAX_MEETING_TITLE = 200;
/** Matches MAX_BULK_DOCUMENTS in documentBulk.ts — an agenda feeds that function. */
export const MAX_AGENDA_DOCUMENTS = 500;

export interface ReviewMeetingRow {
  id: number;
  title: string;
  scheduled_at: string | null;
  notes: string | null;
  created_by: number;
  created_at: string;
  /** Migration 097 — workspace state machine. */
  meeting_status: MeetingStatus;
  ai_meeting_summary: string | null;
  ai_minutes_generated_at: string | null;
  completed_at: string | null;
  /** Present on list responses. */
  document_count?: number;
  decided_count?: number;
}

export interface AgendaItemRow {
  id: number;
  document_id: number;
  document_number: string;
  title: string;
  current_stage_id: number;
  current_stage_name: string | null;
  added_by: number;
  added_at: string;
  /** Migration 097 — the committee's resolution on this item. */
  decision: MeetingDecision | null;
  decision_by: number | null;
  decision_by_name: string | null;
  decision_at: string | null;
  decision_notes: string | null;
  conditions: string | null;
  discussion_summary: string | null;
  brand_name: string | null;
  compliance_risk_score: number | null;
}

/**
 * What an MLR committee can resolve about an item.
 *
 * 'approved_with_conditions' is NOT an approval as far as the workflow engine is
 * concerned: the batch approval flow acts only on 'approved', because a
 * conditional approval by definition has outstanding work before the material
 * may carry an approval code. The distinction is the whole reason the value
 * exists separately.
 */
export const MEETING_DECISIONS = [
  "approved",
  "approved_with_conditions",
  "rejected",
  "deferred",
] as const;
export type MeetingDecision = (typeof MEETING_DECISIONS)[number];

export const MEETING_STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const;
export type MeetingStatus = (typeof MEETING_STATUSES)[number];

const MEETING_COLUMNS = `id, title, scheduled_at, notes, created_by, created_at,
        meeting_status, ai_meeting_summary, ai_minutes_generated_at, completed_at`;

export type MeetingErrorCode =
  | "title_required"
  | "title_too_long"
  | "meeting_not_found"
  | "document_not_found"
  | "document_not_readable"
  | "agenda_empty"
  | "agenda_too_large"
  | "invalid_scheduled_at"
  | "invalid_decision"
  | "conditions_required"
  | "rejection_notes_required"
  | "not_on_agenda"
  | "invalid_meeting_status"
  | "no_approved_decisions"
  | "signature_meaning_required"
  | "office_conversion_unavailable";

export class ReviewMeetingError extends Error {
  constructor(public readonly code: MeetingErrorCode, message?: string) {
    super(message ?? code);
    this.name = "ReviewMeetingError";
  }
}

/**
 * Normalise an incoming scheduled_at.
 *
 * Accepts null (an unscheduled draft agenda is legitimate — you build the list
 * before you book the room) and any string Date can parse. Anything else is
 * refused rather than silently stored as null, which would quietly lose the
 * user's intent.
 */
function normaliseScheduledAt(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string") throw new ReviewMeetingError("invalid_scheduled_at");
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new ReviewMeetingError("invalid_scheduled_at");
  return d.toISOString();
}

function normaliseTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (!title) throw new ReviewMeetingError("title_required");
  if (title.length > MAX_MEETING_TITLE) throw new ReviewMeetingError("title_too_long");
  return title;
}

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------

export async function listMeetings(tdb: TenantDb): Promise<ReviewMeetingRow[]> {
  return tdb.all<ReviewMeetingRow>(
    `SELECT m.id, m.title, m.scheduled_at, m.notes, m.created_by, m.created_at,
            m.meeting_status, m.ai_meeting_summary, m.ai_minutes_generated_at, m.completed_at,
            (SELECT COUNT(*) FROM review_meeting_documents rmd
              WHERE rmd.meeting_id = m.id) AS document_count,
            (SELECT COUNT(*) FROM review_meeting_documents rmd2
              WHERE rmd2.meeting_id = m.id AND rmd2.decision IS NOT NULL) AS decided_count
       FROM review_meetings m
      ORDER BY m.scheduled_at DESC NULLS LAST, m.id DESC`,
  );
}

export async function getMeeting(
  tdb: TenantDb, id: number,
): Promise<ReviewMeetingRow | null> {
  const row = await tdb.get<ReviewMeetingRow>(
    `SELECT ${MEETING_COLUMNS} FROM review_meetings WHERE id = ?`,
    [id],
  );
  return row ?? null;
}

export async function createMeeting(
  tdb: TenantDb,
  input: { title: unknown; scheduled_at?: unknown; notes?: unknown; createdBy: number },
): Promise<ReviewMeetingRow> {
  const title = normaliseTitle(input.title);
  const scheduledAt = normaliseScheduledAt(input.scheduled_at);
  const notes = typeof input.notes === "string" ? input.notes : null;

  const id = Number((await tdb.run(
    "INSERT INTO review_meetings (title, scheduled_at, notes, created_by) VALUES (?, ?, ?, ?)",
    [title, scheduledAt, notes, input.createdBy],
  )).lastInsertRowid);
  return (await getMeeting(tdb, id))!;
}

/**
 * Update title, schedule and/or notes. Undefined fields are left alone, so a
 * notes-only save from the meeting screen cannot blank the title.
 */
export async function updateMeeting(
  tdb: TenantDb,
  id: number,
  patch: { title?: unknown; scheduled_at?: unknown; notes?: unknown },
): Promise<ReviewMeetingRow> {
  const existing = await getMeeting(tdb, id);
  if (!existing) throw new ReviewMeetingError("meeting_not_found");

  const title = patch.title !== undefined ? normaliseTitle(patch.title) : existing.title;
  const scheduledAt = patch.scheduled_at !== undefined
    ? normaliseScheduledAt(patch.scheduled_at)
    : existing.scheduled_at;
  const notes = patch.notes !== undefined
    ? (typeof patch.notes === "string" ? patch.notes : null)
    : existing.notes;

  await tdb.run(
    "UPDATE review_meetings SET title = ?, scheduled_at = ?, notes = ? WHERE id = ?",
    [title, scheduledAt, notes, id],
  );
  return (await getMeeting(tdb, id))!;
}

export async function deleteMeeting(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getMeeting(tdb, id);
  if (!existing) throw new ReviewMeetingError("meeting_not_found");
  // Unlike a binder — which refuses deletion while non-empty because it is a
  // filing location — a meeting is an event, so a cancelled one takes its
  // agenda with it. The decisions it produced live in document_transitions and
  // the audit chain, and are untouched.
  await tdb.run("DELETE FROM review_meeting_documents WHERE meeting_id = ?", [id]);
  await tdb.run("DELETE FROM review_meetings WHERE id = ?", [id]);
}

// ---------------------------------------------------------------------------
// Agenda
// ---------------------------------------------------------------------------

/**
 * The agenda, FILTERED to what this caller may read.
 *
 * A meeting is a shared object, but the library is not: a reviewer scoped to
 * one brand who opens a cross-brand meeting sees the items they could have
 * opened directly and nothing else. The alternative — refusing the whole
 * meeting — would make shared agendas unusable, and showing everything would
 * make an agenda a way to enumerate the library.
 */
export async function listAgenda(
  tdb: TenantDb, meetingId: number, userId: number,
): Promise<AgendaItemRow[]> {
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const rows = await tdb.all<AgendaItemRow>(
    `SELECT rmd.id, rmd.document_id, rmd.added_by, rmd.added_at,
            rmd.decision, rmd.decision_by, rmd.decision_at, rmd.decision_notes,
            rmd.conditions, rmd.discussion_summary,
            d.document_number, d.title, d.current_stage_id, d.compliance_risk_score,
            (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name,
            (SELECT b.name FROM brands b WHERE b.id = d.brand_id) AS brand_name,
            (SELECT u.name FROM users u WHERE u.id = rmd.decision_by) AS decision_by_name
       FROM review_meeting_documents rmd
       JOIN documents d ON d.id = rmd.document_id
      WHERE rmd.meeting_id = ?
      ORDER BY rmd.added_at ASC, rmd.id ASC`,
    [meetingId],
  );
  if (rows.length === 0) return [];

  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const visible: AgendaItemRow[] = [];
  for (const row of rows) {
    const doc = await tdb.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?", [row.document_id],
    );
    if (doc && await canRead(tdb, effectiveRoleIds, doc, userId)) visible.push(row);
  }
  return visible;
}

/**
 * Put a document on the agenda.
 *
 * Refuses a document the caller cannot read — an agenda must not become a way
 * to hand someone a pointer to material they have no access to, nor to
 * enumerate ids by probing which ones are accepted. (`document_not_found` and
 * `document_not_readable` are distinguished only because the caller genuinely
 * may read SOME documents; a document in another tenant is invisible to the
 * tenantDb wrapper and so reports not_found, leaking nothing.)
 */
export async function addDocumentToAgenda(
  tdb: TenantDb,
  meetingId: number,
  documentId: number,
  userId: number,
): Promise<void> {
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const doc = await tdb.get<DocumentRow>(
    "SELECT * FROM documents WHERE id = ?", [documentId],
  );
  if (!doc) throw new ReviewMeetingError("document_not_found");

  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new ReviewMeetingError("document_not_readable");
  }

  const count = await tdb.get<{ n: string }>(
    "SELECT COUNT(*) AS n FROM review_meeting_documents WHERE meeting_id = ?", [meetingId],
  );
  if (Number(count?.n ?? 0) >= MAX_AGENDA_DOCUMENTS) {
    throw new ReviewMeetingError("agenda_too_large");
  }

  // The UNIQUE(meeting_id, document_id) index makes a repeat add a no-op
  // rather than a second line item, without a read-then-write race.
  await tdb.run(
    `INSERT INTO review_meeting_documents (meeting_id, document_id, added_by)
     VALUES (?, ?, ?)
     ON CONFLICT (meeting_id, document_id) DO NOTHING`,
    [meetingId, documentId, userId],
  );
}

/**
 * Take a document off the agenda.
 *
 * Gated on readability for the same reason adding is: a caller who cannot see
 * a document should not be able to discover it is on an agenda by removing it
 * and observing whether anything happened.
 */
export async function removeDocumentFromAgenda(
  tdb: TenantDb,
  meetingId: number,
  documentId: number,
  userId: number,
): Promise<void> {
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const doc = await tdb.get<DocumentRow>(
    "SELECT * FROM documents WHERE id = ?", [documentId],
  );
  if (!doc) throw new ReviewMeetingError("document_not_found");
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new ReviewMeetingError("document_not_readable");
  }

  await tdb.run(
    "DELETE FROM review_meeting_documents WHERE meeting_id = ? AND document_id = ?",
    [meetingId, documentId],
  );
}

/** Which meetings a document is on — for the document detail page. */
export async function listMeetingsForDocument(
  tdb: TenantDb, documentId: number,
): Promise<ReviewMeetingRow[]> {
  return tdb.all<ReviewMeetingRow>(
    `SELECT m.id, m.title, m.scheduled_at, m.notes, m.created_by, m.created_at
       FROM review_meetings m
       JOIN review_meeting_documents rmd ON rmd.meeting_id = m.id
      WHERE rmd.document_id = ?
      ORDER BY m.scheduled_at DESC NULLS LAST, m.id DESC`,
    [documentId],
  );
}

// ---------------------------------------------------------------------------
// Batch approval
// ---------------------------------------------------------------------------

export interface BatchApprovalInput {
  targetStageId: number;
  comment?: string;
  assignedUserId?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface BatchApprovalResult extends BulkResult {
  meeting_id: number;
  /** The agenda ids actually submitted — i.e. the caller-visible ones. */
  requested_ids: number[];
}

/**
 * Run the meeting's agenda through the existing bulkTransition.
 *
 * The ONLY things this function does are resolve the agenda and call that
 * function. It deliberately does not pre-screen rows, retry failures, or
 * reshape the result: bulkTransition already answers per row with the same
 * {code, status} the single-document route would have produced, and rewriting
 * that here would make a failure inside a meeting read differently from the
 * identical failure outside one.
 *
 * The agenda is resolved through `listAgenda`, so the batch operates on exactly
 * the documents this caller can see. A reviewer cannot transition a document
 * they could not open, whether or not somebody else put it on the agenda —
 * bulkTransition re-checks canRead per row anyway, so this is belt and braces
 * on purpose.
 */
export async function runBatchApproval(
  rawDb: Db,
  tenantId: number,
  userId: number,
  meetingId: number,
  input: BatchApprovalInput,
): Promise<BatchApprovalResult> {
  const tdb = getTenantDb(rawDb, tenantId);
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const agenda = await listAgenda(tdb, meetingId, userId);
  const documentIds = agenda.map((a) => a.document_id);
  if (documentIds.length === 0) throw new ReviewMeetingError("agenda_empty");

  const result = await bulkTransition(rawDb, tenantId, userId, {
    documentIds,
    targetStageId: input.targetStageId,
    comment: input.comment,
    assignedUserId: input.assignedUserId ?? null,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  });

  return { ...result, meeting_id: meetingId, requested_ids: documentIds };
}

// ---------------------------------------------------------------------------
// Meeting workspace — per-document decisions and the meeting state machine
// ---------------------------------------------------------------------------

/**
 * Record (or re-record) the committee's resolution on one agenda item.
 *
 * Re-recording is allowed on purpose: a committee revisits an item after
 * discussion, and forcing them to delete and re-add the agenda row to change a
 * decision would be worse than letting them change it. The change is not
 * silent — the route writes an audit row for every call, so the sequence of
 * resolutions stays visible.
 *
 * This does NOT move the document. It is a minute, not a transition: the
 * workflow engine is driven separately by runSignedBatchApproval /
 * runMeetingBatchReject, which is what makes it possible to review the whole
 * agenda first and execute afterwards.
 */
export async function recordDecision(
  tdb: TenantDb,
  meetingId: number,
  documentId: number,
  userId: number,
  input: {
    decision: unknown;
    decision_notes?: unknown;
    conditions?: unknown;
    discussion_summary?: unknown;
  },
  now: Date = new Date(),
): Promise<AgendaItemRow> {
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const decision = typeof input.decision === "string" ? input.decision.trim() : "";
  if (!(MEETING_DECISIONS as readonly string[]).includes(decision)) {
    throw new ReviewMeetingError(
      "invalid_decision",
      `decision must be one of: ${MEETING_DECISIONS.join(", ")}`,
    );
  }
  const conditions = typeof input.conditions === "string" ? input.conditions.trim() : "";
  const notes = typeof input.decision_notes === "string" ? input.decision_notes.trim() : "";
  const discussion = typeof input.discussion_summary === "string"
    ? input.discussion_summary.trim()
    : "";

  // A conditional approval with no conditions, or a rejection with no reason, is
  // not a minute anybody can act on later.
  if (decision === "approved_with_conditions" && !conditions) {
    throw new ReviewMeetingError("conditions_required", "conditions are required for a conditional approval");
  }
  if ((decision === "rejected" || decision === "deferred") && !notes) {
    throw new ReviewMeetingError(
      "rejection_notes_required",
      `decision_notes are required when the decision is "${decision}"`,
    );
  }

  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new ReviewMeetingError("document_not_found");
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
    throw new ReviewMeetingError("document_not_readable");
  }

  const updated = await tdb.run(
    `UPDATE review_meeting_documents
        SET decision = ?, decision_by = ?, decision_at = ?, decision_notes = ?,
            conditions = ?, discussion_summary = ?
      WHERE meeting_id = ? AND document_id = ?`,
    [
      decision, userId, now.toISOString(), notes || null,
      conditions || null, discussion || null,
      meetingId, documentId,
    ],
  );
  if (updated.changes !== 1) throw new ReviewMeetingError("not_on_agenda");

  const agenda = await listAgenda(tdb, meetingId, userId);
  return agenda.find((a) => a.document_id === documentId)!;
}

/**
 * Move the meeting's own state. 'scheduled' → 'in_progress' → 'completed',
 * with 'cancelled' reachable from either of the first two.
 *
 * The transitions are checked rather than being a free-form write so the
 * workspace cannot reopen a completed meeting by replaying a stale request —
 * a completed meeting's minutes have been generated against a fixed set of
 * decisions, and reopening it would leave them describing a meeting that has
 * since changed.
 */
const ALLOWED_STATUS_MOVES: Record<MeetingStatus, MeetingStatus[]> = {
  scheduled: ["in_progress", "cancelled"],
  in_progress: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

export async function setMeetingStatus(
  tdb: TenantDb,
  meetingId: number,
  next: MeetingStatus,
  now: Date = new Date(),
): Promise<ReviewMeetingRow> {
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const current = (meeting.meeting_status ?? "scheduled") as MeetingStatus;
  if (current === next) return meeting;
  if (!ALLOWED_STATUS_MOVES[current]?.includes(next)) {
    throw new ReviewMeetingError(
      "invalid_meeting_status",
      `a meeting in "${current}" cannot move to "${next}"`,
    );
  }

  await tdb.run(
    "UPDATE review_meetings SET meeting_status = ?, completed_at = ? WHERE id = ?",
    [next, next === "completed" ? now.toISOString() : meeting.completed_at, meetingId],
  );
  return (await getMeeting(tdb, meetingId))!;
}

// ---------------------------------------------------------------------------
// Signed batch approval (F12)
// ---------------------------------------------------------------------------

/**
 * THE POINT OF THIS FUNCTION, and why it does not go through bulkTransition.
 *
 * bulkTransition deliberately supplies NO signing context (see its header), so
 * a batch into a stage with requires_esignature = 1 fails for every row. For a
 * bulk action fired from a list view that is right — nobody signed anything.
 *
 * An MLR committee meeting is the one case where it is not. The committee sat
 * through each item, resolved each one individually, and the chair then
 * authenticates ONCE to execute what was resolved. What makes that compliant is
 * not the single password prompt but what is written afterwards: this function
 * captures a SEPARATE esignatures row per document, each bound to that
 * document's own current version data (bindingHash over data_json), each
 * hash-chained, each independently verifiable. One human act, N distinct
 * signatures — which is exactly the arrangement the parallel-review
 * consolidation path already uses, and it reuses the same two functions
 * (captureEsignature + performTransitionTx's preCapturedEsignatureId) rather
 * than a second implementation of signing.
 *
 * PER-DOCUMENT TRANSACTION, not one for the batch: a document that fails a
 * content gate must not roll back the signature and the approval code of a
 * document that passed. The signature is captured inside the SAME transaction
 * as the transition it authorises, so a failed transition can never leave an
 * orphan signature behind claiming an approval that did not happen.
 *
 * The password is verified by the ROUTE before this is called — this function
 * never sees it.
 */
export interface SignedBatchInput {
  /** Explicit list; the caller decides, which is what the workspace's per-item decisions produce. */
  documentIds: number[];
  targetStageId: number;
  signatureMeaning: string;
  signatureStatementText?: string;
  comment?: string;
  assignedUserId?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface SignedBatchRowResult {
  document_id: number;
  esignature_id: number | null;
  approval_code: string | null;
  binding_hash: string | null;
}

export interface SignedBatchResult {
  meeting_id: number;
  requested_ids: number[];
  succeeded: number;
  failed: number;
  succeeded_rows: SignedBatchRowResult[];
  errors: { document_id: number; error: string; status: number; message?: string }[];
}

export async function runSignedBatchApproval(
  rawDb: Db,
  tenantId: number,
  userId: number,
  meetingId: number,
  input: SignedBatchInput,
): Promise<SignedBatchResult> {
  const tdb = getTenantDb(rawDb, tenantId);
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const meaning = (input.signatureMeaning ?? "").trim();
  if (!meaning) throw new ReviewMeetingError("signature_meaning_required");

  // Only documents that are BOTH on this caller's visible agenda AND in the
  // requested set. The agenda is the authorisation boundary, exactly as it is
  // for runBatchApproval.
  const agenda = await listAgenda(tdb, meetingId, userId);
  const onAgenda = new Set(agenda.map((a) => a.document_id));
  const documentIds = input.documentIds.filter((id) => onAgenda.has(id));
  if (documentIds.length === 0) throw new ReviewMeetingError("agenda_empty");

  const result: SignedBatchResult = {
    meeting_id: meetingId,
    requested_ids: documentIds,
    succeeded: 0,
    failed: 0,
    succeeded_rows: [],
    errors: [],
  };

  for (const documentId of documentIds) {
    const fail = (error: string, status: number, message?: string): void => {
      result.failed += 1;
      result.errors.push({ document_id: documentId, error, status, message });
    };

    let transitionId: number;
    let toStage: StageRow | undefined;
    try {
      const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
      if (!doc) { fail("not_found", 404); continue; }
      if (doc.current_stage_id === input.targetStageId) {
        fail("already_in_target_stage", 409); continue;
      }
      // listAvailableTransitions already applies canTransition AND (after F7)
      // the transition's own conditions_json, so the edge picked here is one
      // this user is genuinely entitled to take on this document.
      const available = await listAvailableTransitions(tdb, userId, documentId);
      const match = available.find((a) => a.transition.to_stage_id === input.targetStageId);
      if (!match) { fail("transition_not_available", 403); continue; }
      transitionId = match.transition.id;
      toStage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [input.targetStageId]);
      if (!toStage) { fail("stage_not_found", 404); continue; }
    } catch (e) {
      fail("transition_lookup_failed", 500, (e as Error).message);
      continue;
    }

    try {
      const row = await withTransaction(async (tx): Promise<SignedBatchRowResult> => {
        const ttdb = getTenantDb(tx, tenantId);
        const doc = await ttdb.get<DocumentRow>(
          "SELECT * FROM documents WHERE id = ?", [documentId],
        );
        if (!doc) throw new ReviewMeetingError("document_not_found");

        const signing: SigningContext = {
          meaning,
          statementText: input.signatureStatementText?.trim()
            || `Approved at MLR review meeting "${meeting.title}".`,
          intent: "approve",
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        };

        // One signature per document, bound to THAT document's version hash.
        const esignatureId = await captureEsignature(tx, ttdb, {
          tenantId,
          userId,
          doc,
          toStage: toStage!,
          signing,
          isSendBack: false,
          actionTypeLabel: "forward",
          now: new Date(),
        });

        const moved = await performTransitionTx(tx, tenantId, userId, {
          documentId,
          transitionId,
          comment: input.comment,
          assignedUserId: input.assignedUserId ?? null,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          preCapturedEsignatureId: esignatureId,
        });

        const sig = await ttdb.get<{ binding_hash: string }>(
          "SELECT binding_hash FROM esignatures WHERE id = ?", [esignatureId],
        );

        // The committee's minute and the executed outcome are written together.
        //
        // The "not already approved" guard is written as
        // `(decision IS NULL OR decision <> ?)` with a PARAMETER rather than as
        // `decision IS DISTINCT FROM 'approved'`. The tenantDb wrapper parses
        // and re-stringifies every statement to inject the tenant predicate, and
        // its parser turns the string literal in an IS DISTINCT FROM into a
        // quoted IDENTIFIER — the query came back as
        // `IS DISTINCT FROM "approved"` and failed with `column "approved" does
        // not exist`. Parameters survive that round trip; bare literals in that
        // position do not.
        await ttdb.run(
          `UPDATE review_meeting_documents
              SET decision = ?, decision_by = ?, decision_at = ?
            WHERE meeting_id = ? AND document_id = ?
              AND (decision IS NULL OR decision <> ?)`,
          ["approved", userId, new Date().toISOString(), meetingId, documentId, "approved"],
        );

        return {
          document_id: documentId,
          esignature_id: esignatureId,
          approval_code: moved.approvalCode ?? null,
          binding_hash: sig?.binding_hash ?? null,
        };
      });
      result.succeeded += 1;
      result.succeeded_rows.push(row);
    } catch (e) {
      const described = describeTransitionError(e);
      fail(described.error, described.status, described.message);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Batch reject (F12, second half)
// ---------------------------------------------------------------------------

/**
 * Send back every named document with its OWN comment.
 *
 * Per-document comments rather than one shared one, because a send-back comment
 * is the instruction the author has to act on — "the committee rejected eight
 * things" is not actionable, "the ISI is missing from page 2" is.
 *
 * A send-back into a signing stage is signed with intent "reject", which is the
 * only intent captureEsignature permits for a send_back (see its CMS-165 note),
 * so the same one-signature-per-document arrangement holds on this side too.
 */
export async function runMeetingBatchReject(
  rawDb: Db,
  tenantId: number,
  userId: number,
  meetingId: number,
  input: {
    comments: Record<string, string>;
    signatureMeaning?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<SignedBatchResult> {
  const tdb = getTenantDb(rawDb, tenantId);
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");

  const agenda = await listAgenda(tdb, meetingId, userId);
  const onAgenda = new Set(agenda.map((a) => a.document_id));
  const documentIds = Object.keys(input.comments)
    .map(Number)
    .filter((id) => Number.isInteger(id) && onAgenda.has(id));
  if (documentIds.length === 0) throw new ReviewMeetingError("agenda_empty");

  const result: SignedBatchResult = {
    meeting_id: meetingId,
    requested_ids: documentIds,
    succeeded: 0,
    failed: 0,
    succeeded_rows: [],
    errors: [],
  };

  for (const documentId of documentIds) {
    const comment = (input.comments[String(documentId)] ?? "").trim();
    const fail = (error: string, status: number, message?: string): void => {
      result.failed += 1;
      result.errors.push({ document_id: documentId, error, status, message });
    };
    if (!comment) { fail("comment_required", 400, "a send-back needs a per-document comment"); continue; }

    let transitionId: number;
    let toStage: StageRow | undefined;
    let needsSignature = false;
    try {
      const available = await listAvailableTransitions(tdb, userId, documentId);
      const match = available.find((a) => a.transition.action_type === "send_back");
      if (!match) { fail("transition_not_available", 403, "no send-back transition available"); continue; }
      transitionId = match.transition.id;
      needsSignature = match.esignatureRequired;
      toStage = await tdb.get<StageRow>(
        "SELECT * FROM stages WHERE id = ?", [match.transition.to_stage_id],
      );
      if (!toStage) { fail("stage_not_found", 404); continue; }
    } catch (e) {
      fail("transition_lookup_failed", 500, (e as Error).message);
      continue;
    }

    try {
      const row = await withTransaction(async (tx): Promise<SignedBatchRowResult> => {
        const ttdb = getTenantDb(tx, tenantId);
        let esignatureId: number | null = null;
        if (needsSignature) {
          const doc = await ttdb.get<DocumentRow>(
            "SELECT * FROM documents WHERE id = ?", [documentId],
          );
          if (!doc) throw new ReviewMeetingError("document_not_found");
          esignatureId = await captureEsignature(tx, ttdb, {
            tenantId,
            userId,
            doc,
            toStage: toStage!,
            signing: {
              meaning: (input.signatureMeaning ?? "").trim() || "rejected",
              statementText: `Sent back at MLR review meeting "${meeting.title}".`,
              intent: "reject",
              ipAddress: input.ipAddress ?? null,
              userAgent: input.userAgent ?? null,
            },
            isSendBack: true,
            actionTypeLabel: "send_back",
            now: new Date(),
          });
        }

        await performTransitionTx(tx, tenantId, userId, {
          documentId,
          transitionId,
          comment,
          assignedUserId: null,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
          ...(esignatureId != null ? { preCapturedEsignatureId: esignatureId } : {}),
        });

        const sig = esignatureId != null
          ? await ttdb.get<{ binding_hash: string }>(
              "SELECT binding_hash FROM esignatures WHERE id = ?", [esignatureId],
            )
          : undefined;

        await ttdb.run(
          `UPDATE review_meeting_documents
              SET decision = 'rejected', decision_by = ?, decision_at = ?,
                  decision_notes = COALESCE(NULLIF(decision_notes, ''), ?)
            WHERE meeting_id = ? AND document_id = ?`,
          [userId, new Date().toISOString(), comment, meetingId, documentId],
        );

        return {
          document_id: documentId,
          esignature_id: esignatureId,
          approval_code: null,
          binding_hash: sig?.binding_hash ?? null,
        };
      });
      result.succeeded += 1;
      result.succeeded_rows.push(row);
    } catch (e) {
      const described = describeTransitionError(e);
      fail(described.error, described.status, described.message);
    }
  }

  return result;
}
