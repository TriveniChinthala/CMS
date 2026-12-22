/**
 * Asynchronous bulk document jobs (migration 106) — Veeva "Bulk Document
 * Actions" parity.
 *
 * WHAT THIS IS
 *   The HTTP request that starts a bulk action validates it, records a
 *   `bulk_jobs` row and answers 202 with the job id. The per-document work runs
 *   afterwards, in this backend process, and the requester is told the outcome
 *   through an in-app notification and an email listing which documents
 *   succeeded and which failed, with the reason for each.
 *
 * WHAT THIS IS NOT
 *   A second implementation of any gate. Every executor below calls the SAME
 *   per-document function the single-document route calls (transitionOne ->
 *   performTransition, updateOne -> updateDocumentData, archiveOne, the binder
 *   service's addDocumentToBinder, …), once per document, with the caller's
 *   own identity. A bulk job grants nothing acting one-at-a-time would not.
 *
 * EXECUTION MODEL (the export_jobs pattern — there is no external queue)
 *   - Jobs run in-process. At most MAX_CONCURRENT_JOBS run at once; the rest
 *     wait in an in-memory FIFO.
 *   - A per-document lock serialises mutations: two jobs (or two documents in
 *     the same job, if an id were ever repeated) never run a per-document
 *     mutation on the same document concurrently.
 *   - Progress and every per-document outcome are written to the row as they
 *     happen, so a poller sees live progress and nothing is lost if the
 *     process dies mid-job.
 *   - On SIGTERM/SIGINT (services/shutdown.ts) nothing new is started or
 *     accepted; running jobs get a bounded drain, and whatever is still
 *     queued or running when the process exits is left to boot recovery.
 *   - On boot, recoverOrphanedBulkJobs() closes any job still marked queued or
 *     running as FAILED (the locks and the queue that protected it are gone,
 *     and silently resuming half a regulated batch is not safe) and notifies
 *     its owner, keeping the outcomes already recorded.
 *
 * TENANT SCOPING
 *   jsonb casts do not survive the tenantDb SQL rewriter, so this module talks
 *   to the raw Db and every statement carries an explicit tenant_id clause —
 *   the same arrangement services/dam/export-engine.ts has for export_jobs.
 *   `bulk_jobs` is still registered in TENANT_SCOPED_TABLES for every other
 *   caller.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { SHUTTING_DOWN_MESSAGE, isShuttingDown } from "../lib/shutdown.js";
import { writeAudit } from "./audit.js";
import {
  BinderValidationError,
  addDocumentToBinder,
  auditBinderMembership,
} from "./documentBinder.js";
import {
  addHoldItems,
  cascadeHoldToRelated,
  getLegalHold,
  isUnderLegalHold,
  parseHoldRemovalReason,
  releaseHoldItem,
} from "./dam/legal-hold.js";
import { canRead, isDocumentWithdrawn, type DocumentRow } from "./document.js";
import { TaskAssignmentError, canReassign, reassignTask } from "./taskPriority.js";
import {
  MAX_ASYNC_BULK_DOCUMENTS,
  archiveOne,
  auditBulkTransition,
  buildBulkContext,
  prepareBulkUpdate,
  transitionOne,
  updateOne,
  type BulkContext,
  type BulkItemOutcome,
  type PreparedBulkUpdate,
  type TransitionStepInput,
} from "./documentBulk.js";
import {
  appOrigin,
  createNotification,
  sendNotification,
  type NotificationContext,
} from "./notifications.js";
import { notifyBinderMembershipChange } from "./binderNotifications.js";
import {
  NotificationDigest,
  collectNotificationDigest,
  sendNotificationDigest,
  type DigestEntry,
} from "./notificationDigest.js";

export type BulkJobAction =
  | "transition" | "update" | "archive" | "binder_add" | "legal_hold"
  | "reassign" | "export" | "upload" | "cart_add" | "binder_autofile"
  | "compliance_package_create" | "compliance_package_generate" | "web_capture";

export type BulkJobStatus = "queued" | "running" | "completed" | "completed_with_errors" | "failed";

export const BULK_JOB_ACTIONS: readonly BulkJobAction[] = [
  "transition", "update", "archive", "binder_add", "legal_hold", "reassign", "export", "upload", "cart_add",
  "binder_autofile", "compliance_package_create", "compliance_package_generate", "web_capture",
];

/** Human label per action, used in notifications and the UI. */
export const BULK_ACTION_LABELS: Record<BulkJobAction, string> = {
  transition: "Change state",
  update: "Edit fields",
  archive: "Archive",
  binder_add: "Add to binder",
  legal_hold: "Legal hold",
  reassign: "Reassign",
  export: "Export",
  upload: "Upload",
  cart_add: "Add to cart",
  binder_autofile: "Auto-file binder",
  compliance_package_create: "Create compliance package binder",
  compliance_package_generate: "Generate Form 2253 data sheet",
  web_capture: "Capture web page",
};

/** Jobs allowed to run at the same time in this process. */
export const MAX_CONCURRENT_JOBS = 2;

/** Failures listed individually in the completion email before "and N more". */
export const EMAIL_FAILURE_LIST_CAP = 20;

export interface BulkJobResultEntry extends BulkItemOutcome {
  /** Filled in when the document exists and the caller can read it. */
  document_number?: string | null;
  // --- Bulk upload ("upload") rows only. Such a row is identified by its
  // manifest line, not a document: document_id is 0 unless one was created.
  /** 1-based manifest line (header = 1). */
  row?: number;
  /** The row's title cell. */
  title?: string;
  outcome?: "created" | "failed" | "skipped_duplicate";
  asset_id?: number;
  file_name?: string;
  /** Existing documents the row duplicates (same title + same file hash) that
   *  the uploader can read. Unreadable matches are only counted. */
  duplicate_of?: Array<{ document_id: number; document_number: string }>;
  /** How many matching documents the uploader cannot read. */
  duplicate_hidden?: number;
}

export interface BulkJobRow {
  id: number;
  tenant_id: number;
  user_id: number;
  action: BulkJobAction;
  status: BulkJobStatus;
  params: Record<string, unknown>;
  document_ids: number[];
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  results: BulkJobResultEntry[];
  summary: Record<string, unknown> | null;
  error_message: string | null;
  /** Per-document notices collected for the end-of-job digest (migration
   *  122). Server-side only: bulkJobResponse never returns it. */
  notification_digest?: DigestEntry[];
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export class BulkJobRejectedError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
    this.name = "BulkJobRejectedError";
  }
}

// ---------------------------------------------------------------------------
// Executors
//
// `prepare` runs once per job and validates everything that is the same for
// every document (e.g. the division exists, the binder exists). A prepare
// failure fails the whole job before any document is touched. `step` handles
// ONE document and must never throw for a per-document reason — it returns a
// failed outcome instead. `finalize` may record a batch-level audit/summary.
// ---------------------------------------------------------------------------

export interface BulkExecutor<P = unknown> {
  prepare?: (ctx: BulkContext, params: Record<string, unknown>) => Promise<P>;
  /**
   * Whole-job executors (e.g. binder auto-filing) work out their documents
   * themselves instead of iterating a fixed id list: `runAll` replaces the
   * per-document loop, reports one outcome per document through `record`, and
   * returns the job summary. Such jobs may be created with no document ids.
   */
  runAll?: (
    ctx: BulkContext,
    prepared: P,
    params: Record<string, unknown>,
    record: (entry: BulkJobResultEntry) => Promise<void>,
  ) => Promise<Record<string, unknown> | void>;
  step?: (ctx: BulkContext, documentId: number, prepared: P, params: Record<string, unknown>) => Promise<BulkItemOutcome>;
  finalize?: (
    ctx: BulkContext,
    job: BulkJobRow,
    prepared: P,
    totals: { succeeded: number; failed: number },
  ) => Promise<Record<string, unknown> | void>;
}

const EXECUTORS = new Map<BulkJobAction, BulkExecutor<unknown>>();

export function registerBulkExecutor<P>(action: BulkJobAction, executor: BulkExecutor<P>): void {
  EXECUTORS.set(action, executor as BulkExecutor<unknown>);
}

export function hasBulkExecutor(action: BulkJobAction): boolean {
  return EXECUTORS.has(action);
}

// transition — performTransition via transitionOne (no signing context).
registerBulkExecutor<TransitionStepInput>("transition", {
  prepare: async (_ctx, params) => {
    const targetStageId = Number(params.target_stage_id);
    if (!Number.isInteger(targetStageId) || targetStageId <= 0) {
      throw new BulkJobRejectedError("invalid_params", "target_stage_id is required");
    }
    const assigned = Number(params.assigned_user_id);
    return {
      targetStageId,
      comment: typeof params.comment === "string" && params.comment.trim() ? params.comment : undefined,
      assignedUserId: Number.isInteger(assigned) && assigned > 0 ? assigned : null,
    };
  },
  step: (ctx, id, prepared) => transitionOne(ctx, id, prepared),
  finalize: async (ctx, job, prepared, totals) => {
    await auditBulkTransition(ctx, {
      ...prepared, requested: job.total, succeeded: totals.succeeded, failed: totals.failed, jobId: job.id,
    });
  },
});

// update — updateDocumentData (merge-safe `data_patch`, or division).
registerBulkExecutor<PreparedBulkUpdate>("update", {
  prepare: async (ctx, params) => prepareBulkUpdate(ctx.tdb, (params.updates ?? {}) as Record<string, unknown>),
  step: (ctx, id, prepared) => updateOne(ctx, id, prepared),
});

// archive — the is_disabled toggle (tenant-admin gate re-checked per doc).
registerBulkExecutor<boolean>("archive", {
  prepare: async (_ctx, params) => params.archive !== false,
  step: (ctx, id, archive) => archiveOne(ctx, id, archive),
});

// binder_add — the binder service's own per-document add (canRead inside).
registerBulkExecutor<number>("binder_add", {
  prepare: async (ctx, params) => {
    const binderId = Number(params.binder_id);
    if (!Number.isInteger(binderId) || binderId <= 0) {
      throw new BulkJobRejectedError("invalid_params", "binder_id is required");
    }
    const binder = await ctx.tdb.get<{ id: number }>("SELECT id FROM document_binders WHERE id = ?", [binderId]);
    if (!binder) throw new BulkJobRejectedError("binder_not_found", "That binder does not exist.", 404);
    return binderId;
  },
  step: async (ctx, documentId, binderId) => {
    try {
      const created = await addDocumentToBinder(ctx.tdb, {
        binderId, documentId, addedBy: ctx.userId, userRoleIds: ctx.effectiveRoleIds,
      });
      // The same audit the single-document binder add writes: one row on the
      // binder and one on the document (its Audit tab).
      if (created) {
        await auditBinderMembership(ctx.rawDb, {
          actorId: ctx.userId, tenantId: ctx.tenantId,
          ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api",
        }, { action: "document.binder.add_document", binderId, documentId, after: { via: "bulk_job" } });
        await notifyBinderMembershipChange(ctx.rawDb, ctx.tenantId, {
          change: "filed", documentId, actorId: ctx.userId, binderId,
        });
      }
      return created
        ? { document_id: documentId, ok: true }
        : { document_id: documentId, ok: true, note: "already_present" };
    } catch (e) {
      if (e instanceof BinderValidationError) {
        const status = e.code === "document_not_found" ? 404 : e.code === "document_not_readable" ? 403 : 400;
        const error = e.code === "document_not_readable" ? "forbidden" : e.code === "document_not_found" ? "not_found" : e.code;
        return { document_id: documentId, ok: false, error, status, message: e.message };
      }
      throw e;
    }
  },
  // L1: a document that was already in the binder "succeeds" without any
  // change — report it apart from the newly filed ones, so the completion
  // notice does not present no-ops as filings.
  finalize: async (ctx, job, _binderId, totals) => {
    const fresh = await getBulkJob(ctx.rawDb, ctx.tenantId, job.id);
    const alreadyPresent = (fresh?.results ?? []).filter((r) => r.ok && r.note === "already_present").length;
    const added = totals.succeeded - alreadyPresent;
    const label = BULK_ACTION_LABELS.binder_add;
    return {
      added,
      already_present: alreadyPresent,
      notification_message: `${label} finished: ${added} added, ${alreadyPresent} already in the binder, `
        + `${totals.failed} failed (of ${job.total}).`,
      ...(alreadyPresent > 0
        ? { outcome_note: `${alreadyPresent} of them ${alreadyPresent === 1 ? "was" : "were"} already in the binder — nothing changed for ${alreadyPresent === 1 ? "it" : "them"}.` }
        : {}),
    };
  },
});

// legal_hold — add to / remove from an existing hold, tenant admins only
// (the /api/admin/legal-holds gate). Adding uses the admin screen's own
// addHoldItems + cascadeHoldToRelated (translations, derivatives, shared
// modules) and writes the same legal_hold.add_items audit per document.
// Removing (M6) needs a reason and a route-side password re-check
// (_reauth_at), releases the documents each removed one cascaded onto the
// hold, and audits every document leaving it with the reason.
interface HoldPrepared {
  holdId: number;
  mode: "add" | "remove";
  cascade: boolean;
  reason: string | null;
  cascadeAdded: number;
  cascadeDocumentIds: Set<number>;
  removed: number;
  cascadeReleasedIds: Set<number>;
}
registerBulkExecutor<HoldPrepared>("legal_hold", {
  prepare: async (ctx, params) => {
    if (!ctx.isAdmin) throw new BulkJobRejectedError("forbidden", "Only a tenant admin can manage legal holds.", 403);
    const holdId = Number(params.hold_id);
    if (!Number.isInteger(holdId) || holdId <= 0) throw new BulkJobRejectedError("invalid_params", "hold_id is required");
    const hold = await getLegalHold(ctx.rawDb, ctx.tenantId, holdId);
    if (!hold) throw new BulkJobRejectedError("hold_not_found", "That legal hold does not exist.", 404);
    const mode = params.mode === "remove" ? "remove" : "add";
    if (mode === "add" && hold.status !== "active") {
      throw new BulkJobRejectedError("hold_not_active", "Documents can only be added to an active legal hold.", 409);
    }
    let reason: string | null = null;
    if (mode === "remove") {
      const parsed = parseHoldRemovalReason(params.reason);
      if (!parsed.ok) throw new BulkJobRejectedError(parsed.error, parsed.message);
      if (typeof params._reauth_at !== "string") {
        throw new BulkJobRejectedError("reauth_required", "Removing documents from a legal hold needs password re-authentication.", 401);
      }
      reason = parsed.reason;
    }
    return {
      holdId, mode, cascade: params.cascade !== false, reason,
      cascadeAdded: 0, cascadeDocumentIds: new Set<number>(), removed: 0, cascadeReleasedIds: new Set<number>(),
    };
  },
  step: async (ctx, documentId, p) => {
    const doc = await ctx.tdb.get<{ id: number }>("SELECT id FROM documents WHERE id = ?", [documentId]);
    if (!doc) return { document_id: documentId, ok: false, error: "not_found", status: 404 };
    if (p.mode === "remove") {
      const out = await releaseHoldItem(ctx.rawDb, ctx.tenantId, p.holdId, { itemType: "document", itemId: documentId });
      const audits = [
        ...(out.removed ? [{ item_type: "document", item_id: documentId, cascade_released: out.cascade_released }] : []),
        ...out.cascade_released.map((id) => ({ item_type: "document", item_id: id, released_with: documentId })),
      ];
      for (const before of audits) {
        await writeAudit(ctx.rawDb, {
          actorId: ctx.userId, actorType: "user", action: "legal_hold.remove_item", module: "compliance",
          targetType: "legal_hold", targetId: p.holdId, tenantId: ctx.tenantId,
          before, reason: p.reason, after: { reason: p.reason },
          ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api",
        }).catch(() => undefined);
      }
      if (out.removed) p.removed++;
      for (const id of out.cascade_released) p.cascadeReleasedIds.add(id);
      const note = [
        out.removed ? null : "not_in_hold",
        out.cascade_released.length > 0 ? `cascade_released_${out.cascade_released.length}` : null,
      ].filter(Boolean).join(",");
      return { document_id: documentId, ok: true, ...(note ? { note } : {}) };
    }
    const added = await addHoldItems(ctx.rawDb, ctx.tenantId, p.holdId, [{ itemType: "document", itemId: documentId }]);
    const cascade = p.cascade ? await cascadeHoldToRelated(ctx.rawDb, ctx.tenantId, p.holdId, documentId) : null;
    if (cascade) {
      p.cascadeAdded += cascade.total_added;
      for (const id of cascade.document_ids) p.cascadeDocumentIds.add(id);
    }
    await writeAudit(ctx.rawDb, {
      actorId: ctx.userId, actorType: "user", action: "legal_hold.add_items", module: "compliance",
      targetType: "legal_hold", targetId: p.holdId, tenantId: ctx.tenantId,
      after: {
        added, items: [{ itemType: "document", itemId: documentId }],
        cascade_added: cascade?.total_added ?? 0, cascade: cascade ? { [documentId]: cascade } : {},
      },
      ipAddress: ctx.ipAddress ?? null, userAgent: ctx.userAgent ?? null, source: "api",
    }).catch(() => undefined);
    const note = [
      added === 0 ? "already_held" : null,
      cascade && cascade.total_added > 0 ? `cascade_added_${cascade.total_added}` : null,
    ].filter(Boolean).join(",");
    return { document_id: documentId, ok: true, ...(note ? { note } : {}) };
  },
  finalize: async (_ctx, _job, p) => (p.mode === "remove"
    ? {
      hold_id: p.holdId,
      mode: p.mode,
      reason: p.reason,
      removed: p.removed,
      cascade_released: p.cascadeReleasedIds.size,
      cascade_released_document_ids: Array.from(p.cascadeReleasedIds).slice(0, 500),
    }
    : {
      hold_id: p.holdId,
      mode: p.mode,
      cascade_added: p.cascadeAdded,
      cascade_document_ids: Array.from(p.cascadeDocumentIds).slice(0, 500),
    }),
});

// reassign — the single-document reassign, per document, with its exact gate
// order (canRead, withdrawn, legal hold, then reassignTask's own
// canReassign + eligible-assignee check, which audits and notifies).
interface ReassignPrepared { toUserId: number; reason: string | null }
registerBulkExecutor<ReassignPrepared>("reassign", {
  prepare: async (ctx, params) => {
    if (!(await canReassign(ctx.tdb, ctx.userId))) {
      throw new BulkJobRejectedError(
        "not_authorized_to_reassign",
        "Only a reviewer-team manager, tenant admin or compliance officer may reassign tasks.",
        403,
      );
    }
    const toUserId = Number(params.to_user_id);
    if (!Number.isInteger(toUserId) || toUserId <= 0) throw new BulkJobRejectedError("invalid_params", "to_user_id is required");
    const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : null;
    return { toUserId, reason };
  },
  step: async (ctx, documentId, p) => {
    const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
    if (!doc) return { document_id: documentId, ok: false, error: "not_found", status: 404 };
    if (!(await canRead(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId))) {
      return { document_id: documentId, ok: false, error: "forbidden", status: 403 };
    }
    if (await isDocumentWithdrawn(ctx.tdb, doc)) return { document_id: documentId, ok: false, error: "withdrawn", status: 403 };
    if (await isUnderLegalHold(ctx.rawDb, ctx.tenantId, "document", documentId)) {
      return { document_id: documentId, ok: false, error: "legal_hold", status: 423, message: "This document is under an active legal hold." };
    }
    try {
      await reassignTask(ctx.rawDb, ctx.tenantId, ctx.userId, documentId, p.toUserId, p.reason);
      return { document_id: documentId, ok: true };
    } catch (e) {
      if (e instanceof TaskAssignmentError) {
        return { document_id: documentId, ok: false, error: "reassign_invalid", status: 400, message: e.message };
      }
      throw e;
    }
  },
});

// ---------------------------------------------------------------------------
// Per-document lock
// ---------------------------------------------------------------------------

const docLocks = new Map<string, Promise<void>>();

/**
 * Run `fn` while holding the lock for (tenant, document). Locks chain: a
 * second caller waits for the first to finish, whatever job it belongs to.
 */
export async function withDocumentLock<T>(tenantId: number, documentId: number, fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(`${tenantId}:${documentId}`, fn);
}

/**
 * The same in-process lock, for keys that are not a document (e.g. the bulk
 * upload's per-tenant duplicate check, which must not interleave with another
 * upload job creating the same title + file).
 */
export async function withKeyedLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = docLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const tail = previous.then(() => mine);
  docLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (docLocks.get(key) === tail) docLocks.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Per-job scratch directories
//
// A job whose input arrives as files (the ZIP + CSV bulk upload) keeps them on
// DISK under BULK_JOB_TEMP_ROOT/<random>, never in memory or in the database.
// The directory is recorded on the job (params._temp_dir, never shown to API
// callers) and removed by the runner when the job ends, whatever the outcome,
// and by recoverOrphanedBulkJobs for a job a restart interrupted.
// ---------------------------------------------------------------------------

export const BULK_JOB_TEMP_ROOT = process.env.BULK_JOB_TMP_DIR
  ? path.resolve(process.env.BULK_JOB_TMP_DIR)
  : path.join(os.tmpdir(), "cms-bulk-jobs");

function isUnderTempRoot(dir: string): boolean {
  const rel = path.relative(BULK_JOB_TEMP_ROOT, path.resolve(dir));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Create a fresh, private scratch directory for one job's input files. */
export async function createJobTempDir(prefix = "job-"): Promise<string> {
  await fs.promises.mkdir(BULK_JOB_TEMP_ROOT, { recursive: true, mode: 0o700 });
  return fs.promises.mkdtemp(path.join(BULK_JOB_TEMP_ROOT, prefix));
}

/**
 * Remove a scratch directory. Refuses anything outside BULK_JOB_TEMP_ROOT, so
 * a corrupted params row can never point the recursive delete elsewhere.
 * Never throws.
 */
export async function removeJobTempDir(dir: unknown): Promise<void> {
  if (typeof dir !== "string" || !dir || !isUnderTempRoot(dir)) return;
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (e) {
    logger.warn({ dir, err: (e as Error).message }, "bulk jobs: could not remove a job's temp directory");
  }
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function normaliseRow(row: BulkJobRow | undefined): BulkJobRow | undefined {
  if (!row) return row;
  return {
    ...row,
    document_ids: Array.isArray(row.document_ids) ? row.document_ids.map(Number) : [],
    results: Array.isArray(row.results) ? row.results : [],
    params: row.params && typeof row.params === "object" ? row.params : {},
    notification_digest: Array.isArray(row.notification_digest) ? row.notification_digest : [],
  };
}

export async function getBulkJob(db: Db, tenantId: number, jobId: number): Promise<BulkJobRow | undefined> {
  return normaliseRow(await db.get<BulkJobRow>(
    "SELECT * FROM bulk_jobs WHERE id = ? AND tenant_id = ?", [jobId, tenantId],
  ));
}

export async function listBulkJobs(
  db: Db,
  tenantId: number,
  userId: number,
  limit = 20,
): Promise<Array<Omit<BulkJobRow, "results" | "document_ids" | "params">>> {
  const n = Math.min(Math.max(Math.floor(limit) || 20, 1), 100);
  return db.all(
    `SELECT id, tenant_id, user_id, action, status, total, processed, succeeded, failed,
            summary, error_message, created_at, started_at, completed_at
       FROM bulk_jobs
      WHERE tenant_id = ? AND user_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ${n}`,
    [tenantId, userId],
  );
}

export interface CreateBulkJobInput {
  action: BulkJobAction;
  documentIds: number[];
  params?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
  /**
   * Whole-job executors only: the expected number of items, so a poller sees
   * "3 of 500" from the start (the runner sets total = processed at the end).
   */
  total?: number;
  /** Extra fields for the document.bulk_job.created audit entry. */
  auditDetails?: Record<string, unknown>;
  /**
   * The route re-verified the caller's password for this job (M6, legal-hold
   * removal). Recorded as runner bookkeeping (_reauth_at), which request data
   * can never set, so an executor can refuse a job queued without it.
   */
  reauthenticated?: boolean;
  /**
   * A per-job scratch directory (under BULK_JOB_TEMP_ROOT) holding the job's
   * input files. Recorded on the job and removed when the job ends — success,
   * failure, or boot-time recovery of an interrupted job.
   */
  tempDir?: string | null;
}

/**
 * Record a job (status `queued`). Validates the size ceiling and that an
 * executor exists; it does NOT start it — call startBulkJob.
 */
export async function createBulkJob(
  db: Db,
  tenantId: number,
  userId: number,
  input: CreateBulkJobInput,
): Promise<number> {
  if (isShuttingDown()) throw new BulkJobRejectedError("server_restarting", SHUTTING_DOWN_MESSAGE, 503);
  if (!BULK_JOB_ACTIONS.includes(input.action) || !EXECUTORS.has(input.action)) {
    throw new BulkJobRejectedError("unsupported_action", `Bulk action "${input.action}" is not available.`);
  }
  const ids = Array.from(new Set(input.documentIds.filter((n) => Number.isInteger(n) && n > 0)));
  const wholeJob = !!EXECUTORS.get(input.action)?.runAll;
  if (ids.length === 0 && !wholeJob) throw new BulkJobRejectedError("document_ids_required", "document_ids is required");
  if (ids.length > MAX_ASYNC_BULK_DOCUMENTS) {
    throw new BulkJobRejectedError(
      "too_many_documents",
      `A bulk action can include at most ${MAX_ASYNC_BULK_DOCUMENTS} documents. Narrow the selection.`,
    );
  }
  if (input.tempDir && !isUnderTempRoot(input.tempDir)) {
    throw new BulkJobRejectedError("invalid_temp_dir", "A job's scratch directory must live under the bulk-job temp root.", 500);
  }
  // Underscore keys (_actor, _temp_dir, _job_id) are runner bookkeeping and
  // only ever set here or by the runner. Drop any a caller passed, so request
  // data can never name a directory for the runner to delete.
  const callerParams = Object.fromEntries(
    Object.entries(input.params ?? {}).filter(([k]) => !k.startsWith("_")),
  );
  const params = {
    ...callerParams,
    // Recorded so per-document audit rows written by the runner carry the
    // originating request's address, as the synchronous path's rows did.
    _actor: { ip: input.ipAddress ?? null, ua: input.userAgent ?? null },
    ...(input.tempDir ? { _temp_dir: input.tempDir } : {}),
    ...(input.reauthenticated ? { _reauth_at: new Date().toISOString() } : {}),
  };
  const total = wholeJob && typeof input.total === "number" && input.total > 0 ? Math.floor(input.total) : ids.length;
  const res = await db.run(
    `INSERT INTO bulk_jobs (tenant_id, user_id, action, status, params, document_ids, total)
     VALUES (?, ?, ?, 'queued', ?::jsonb, ?::jsonb, ?)`,
    [tenantId, userId, input.action, JSON.stringify(params), JSON.stringify(ids), total],
  );
  const jobId = Number(res.lastInsertRowid);
  void writeAudit(db, {
    actorId: userId,
    actorType: "user",
    action: "document.bulk_job.created",
    tenantId,
    module: "documents",
    targetType: "bulk_job",
    targetId: jobId,
    after: { bulk_action: input.action, documents: ids.length, ...(input.auditDetails ?? {}) },
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    source: "api",
  });
  return jobId;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function finalStatus(succeeded: number, failed: number): BulkJobStatus {
  return failed === 0 ? "completed" : "completed_with_errors";
}

async function recordOutcome(
  db: Db,
  tenantId: number,
  jobId: number,
  entry: BulkJobResultEntry,
  digest: NotificationDigest,
): Promise<void> {
  // The notices this document produced are saved with its outcome, so an
  // interrupted job can still send its digest (recoverOrphanedBulkJobs).
  await db.run(
    `UPDATE bulk_jobs
        SET processed = processed + 1,
            succeeded = succeeded + ?,
            failed = failed + ?,
            results = results || ?::jsonb,
            notification_digest = notification_digest || ?::jsonb
      WHERE id = ? AND tenant_id = ?`,
    [entry.ok ? 1 : 0, entry.ok ? 0 : 1, JSON.stringify([entry]), JSON.stringify(digest.takeUnsaved()), jobId, tenantId],
  );
}

/** Save notices collected outside a per-document step (prepare/finalize). */
async function saveDigest(db: Db, tenantId: number, jobId: number, digest: NotificationDigest): Promise<void> {
  const unsaved = digest.takeUnsaved();
  if (unsaved.length === 0) return;
  await db.run(
    "UPDATE bulk_jobs SET notification_digest = notification_digest || ?::jsonb WHERE id = ? AND tenant_id = ?",
    [JSON.stringify(unsaved), jobId, tenantId],
  );
}

/**
 * One notice per recipient for everything the job did to their documents
 * (tracker M7). The person who ran the job is left out: their own completion
 * notification already lists every outcome.
 */
async function sendJobDigest(db: Db, job: BulkJobRow, entries: DigestEntry[]): Promise<void> {
  await sendNotificationDigest(db, job.tenant_id, entries, {
    actorId: job.user_id,
    actionLabel: BULK_ACTION_LABELS[job.action] ?? job.action,
  });
}

/**
 * Run one queued job to completion. Never throws: a job-level failure is
 * recorded on the row. Exported so tests (and the queue) can await it.
 */
export async function runBulkJob(db: Db, tenantId: number, jobId: number): Promise<void> {
  const claimed = await db.run(
    `UPDATE bulk_jobs SET status = 'running', started_at = now()
      WHERE id = ? AND tenant_id = ? AND status = 'queued'`,
    [jobId, tenantId],
  );
  if (claimed.changes === 0) return; // already running/finished, or unknown
  const job = await getBulkJob(db, tenantId, jobId);
  if (!job) return;

  const executor = EXECUTORS.get(job.action);
  const actor = (job.params._actor ?? {}) as { ip?: string | null; ua?: string | null };
  let succeeded = 0;
  let failed = 0;
  // Per-document notices raised while the job runs are collected here and
  // sent as one digest per recipient once it ends (tracker M7).
  const digest = new NotificationDigest();
  await collectNotificationDigest(digest, async () => {
    try {
      if (!executor) throw new BulkJobRejectedError("unsupported_action", `No executor for "${job.action}".`);
      const ctx = await buildBulkContext(db, tenantId, job.user_id, { ipAddress: actor.ip ?? null, userAgent: actor.ua ?? null });
      // `_job_id` lets an executor name its own job (e.g. in a batch audit row).
      const prepared = executor.prepare ? await executor.prepare(ctx, { ...job.params, _job_id: job.id }) : undefined;
      const tdb = getTenantDb(db, tenantId);

      if (executor.runAll) {
        const summary = await executor.runAll(ctx, prepared, job.params, async (entry) => {
          if (entry.ok) succeeded += 1; else failed += 1;
          await recordOutcome(db, tenantId, jobId, { ...entry, document_number: entry.document_number ?? null }, digest);
        });
        await db.run(
          `UPDATE bulk_jobs SET status = ?, completed_at = now(), summary = ?::jsonb, total = processed
            WHERE id = ? AND tenant_id = ?`,
          [finalStatus(succeeded, failed), summary ? JSON.stringify(summary) : null, jobId, tenantId],
        );
      } else for (const documentId of job.document_ids) {
        let outcome: BulkItemOutcome;
        try {
          outcome = await withDocumentLock(tenantId, documentId, () =>
            executor.step!(ctx, documentId, prepared, job.params));
        } catch (e) {
          outcome = { document_id: documentId, ok: false, error: "internal_error", status: 500, message: (e as Error).message };
        }
        const entry: BulkJobResultEntry = { ...outcome, document_id: documentId };
        // Name the document in the result only when the caller may read it —
        // a forbidden / missing row stays an id, exactly as the synchronous
        // bulk endpoints have always reported it.
        if (entry.error !== "forbidden" && entry.error !== "not_found") {
          const d = await tdb.get<{ document_number: string }>(
            "SELECT document_number FROM documents WHERE id = ?", [documentId],
          );
          entry.document_number = d?.document_number ?? null;
        }
        if (entry.ok) succeeded += 1; else failed += 1;
        await recordOutcome(db, tenantId, jobId, entry, digest);
      }

      if (!executor.runAll) {
        const summary = executor.finalize
          ? await executor.finalize(ctx, { ...job, total: job.document_ids.length }, prepared, { succeeded, failed })
          : undefined;
        await db.run(
          `UPDATE bulk_jobs SET status = ?, completed_at = now(), summary = ?::jsonb
            WHERE id = ? AND tenant_id = ?`,
          [finalStatus(succeeded, failed), summary ? JSON.stringify(summary) : null, jobId, tenantId],
        );
      }
    } catch (e) {
      const message = e instanceof BulkJobRejectedError ? e.message : `The job stopped: ${(e as Error).message}`;
      logger.error({ jobId, err: (e as Error).message }, "bulk job failed");
      await db.run(
        `UPDATE bulk_jobs SET status = 'failed', completed_at = now(), error_message = ?
          WHERE id = ? AND tenant_id = ?`,
        [message.slice(0, 2000), jobId, tenantId],
      ).catch(() => undefined);
    }
  });
  await saveDigest(db, tenantId, jobId, digest).catch(() => undefined);

  // The job's input files are no longer needed whatever the outcome.
  await removeJobTempDir(job.params._temp_dir);

  const done = await getBulkJob(db, tenantId, jobId);
  if (done) {
    void writeAudit(db, {
      actorId: done.user_id,
      actorType: "user",
      action: "document.bulk_job.completed",
      tenantId,
      module: "documents",
      targetType: "bulk_job",
      targetId: jobId,
      after: {
        bulk_action: done.action, status: done.status, total: done.total,
        succeeded: done.succeeded, failed: done.failed,
      },
      source: "api",
    });
    await notifyBulkJobFinished(db, done).catch((e) =>
      logger.error({ jobId, err: (e as Error).message }, "bulk job notification failed"));
    // A failed job still reports what it did before it stopped.
    await sendJobDigest(db, done, digest.entries);
  }
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

const queue: Array<{ db: Db; tenantId: number; jobId: number }> = [];
let running = 0;
let idleWaiters: Array<() => void> = [];

/** Nothing running, and nothing queued that this process will still start. */
function isIdle(): boolean {
  return running === 0 && (queue.length === 0 || isShuttingDown());
}

function pump(): void {
  // During shutdown queued jobs stay queued (boot recovery closes them out).
  while (!isShuttingDown() && running < MAX_CONCURRENT_JOBS && queue.length > 0) {
    const next = queue.shift()!;
    running += 1;
    void runBulkJob(next.db, next.tenantId, next.jobId)
      .catch((e) => logger.error({ jobId: next.jobId, err: (e as Error).message }, "bulk job runner threw"))
      .finally(() => {
        running -= 1;
        pump();
        if (isIdle()) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const w of waiters) w();
        }
      });
  }
}

/** Fire-and-forget: queue a recorded job to run in this process. */
export function startBulkJob(db: Db, tenantId: number, jobId: number): void {
  queue.push({ db, tenantId, jobId });
  pump();
}

/** Resolves once no job is running or queued (tests, graceful shutdown).
 *  During shutdown, jobs still waiting in the queue do not count — they will
 *  not be started. */
export function waitForBulkJobsIdle(): Promise<void> {
  if (isIdle()) return Promise.resolve();
  return new Promise((resolve) => { idleWaiters.push(resolve); });
}

// ---------------------------------------------------------------------------
// Restart recovery
// ---------------------------------------------------------------------------

export const INTERRUPTED_MESSAGE =
  "The server restarted before this job finished. The documents already processed are listed "
  + "with their outcome; the rest were not touched. Start the action again for those.";

/**
 * Close out every job left queued or running by a previous process as FAILED
 * and notify its owner. Called once at boot, before any new job can start.
 */
export async function recoverOrphanedBulkJobs(db: Db): Promise<number> {
  const orphans = await db.all<{ id: number; tenant_id: number }>(
    `UPDATE bulk_jobs
        SET status = 'failed', completed_at = now(), error_message = ?
      WHERE status IN ('queued', 'running')
      RETURNING id, tenant_id`,
    [INTERRUPTED_MESSAGE],
  );
  for (const o of orphans) {
    const job = await getBulkJob(db, o.tenant_id, o.id);
    if (job) await removeJobTempDir(job.params._temp_dir);
    if (job) {
      await notifyBulkJobFinished(db, job).catch((e) =>
        logger.error({ jobId: o.id, err: (e as Error).message }, "bulk job recovery notification failed"));
      // The notices for the documents it did process were saved as it went.
      await sendJobDigest(db, job, job.notification_digest ?? []);
    }
  }
  if (orphans.length > 0) logger.warn({ count: orphans.length }, "bulk jobs: interrupted jobs marked failed at startup");
  return orphans.length;
}

// ---------------------------------------------------------------------------
// Notification
// ---------------------------------------------------------------------------

/** Plain-language reason for a failure code, shared with the email body. */
export function describeBulkFailure(entry: Pick<BulkItemOutcome, "error" | "message">): string {
  const COPY: Record<string, string> = {
    not_found: "No longer exists.",
    forbidden: "You do not have access to this document.",
    legal_hold: "Under an active legal hold.",
    document_locked: "Locked — approved content cannot be edited.",
    withdrawn: "Withdrawn documents cannot be changed.",
    transition_not_available: "No transition to that stage is available from its current stage.",
    already_in_target_stage: "Already in the target stage.",
    assignee_required: "Needs an assignee for the target stage.",
    invalid_assignee: "The chosen assignee is not eligible for this document.",
    pre_transition_validation_failed: "Missing required content (asset and/or linked claim).",
    fair_balance_violation: "Fair Balance: a linked efficacy claim is missing its paired safety claim.",
    isi_pi_linkage_violation: "Safety linkage: no PI or ISI linked, or an efficacy claim has no PI substantiation.",
  };
  if (entry.message) return entry.message;
  if (entry.error && COPY[entry.error]) return COPY[entry.error]!;
  if (entry.error && /esignature required/i.test(entry.error)) {
    return "This stage requires an e-signature — transition it individually or through a review meeting.";
  }
  return entry.error ?? "Failed.";
}

/** Build the notification context for a finished (or failed) job. Exported for tests. */
export function buildBulkJobContext(job: BulkJobRow): {
  message: string;
  linkUrl: string;
  context: Record<string, unknown>;
} {
  const label = BULK_ACTION_LABELS[job.action] ?? job.action;
  const failures = job.results.filter((r) => !r.ok);
  const listed = failures.slice(0, EMAIL_FAILURE_LIST_CAP).map((f) => ({
    document_id: f.document_id,
    // A bulk-upload row that created nothing is named by its manifest line.
    document_number: f.document_number ?? (typeof f.row === "number" ? `Row ${f.row}` : null),
    reason: typeof f.row === "number" && f.title ? `"${f.title}": ${describeBulkFailure(f)}` : describeBulkFailure(f),
  }));
  const more = Math.max(0, failures.length - listed.length);
  const summaryLine = listed
    .map((f) => `${f.document_number ?? `#${f.document_id}`} — ${f.reason}`)
    .join("; ") + (more > 0 ? `; and ${more} more` : "");
  const unprocessed = job.total - job.processed;
  // Whole-job executors (auto-filing) may describe their own outcome and
  // point at their own page (the binder) through the summary.
  const customLink = typeof job.summary?.link_url === "string" && job.summary.link_url.startsWith("/app/")
    ? job.summary.link_url : null;
  const linkUrl = customLink ?? `/app/bulk-jobs/${job.id}`;
  const downloadPath = typeof job.summary?.download_url === "string" ? job.summary.download_url : null;
  const message = job.status === "failed"
    ? `${label} stopped before finishing: ${job.succeeded} of ${job.total} succeeded`
      + (unprocessed > 0 ? `, ${unprocessed} not processed.` : ".")
      + (job.error_message ? ` ${job.error_message}` : "")
    : typeof job.summary?.notification_message === "string"
      ? job.summary.notification_message
      : `${label} finished: ${job.succeeded} succeeded, ${job.failed} failed (of ${job.total}).`;
  return {
    message,
    linkUrl,
    context: {
      bulk_job_id: job.id,
      bulk_action: label,
      bulk_status: job.status,
      bulk_total: job.total,
      bulk_succeeded: job.succeeded,
      bulk_failed: job.failed + (job.status === "failed" ? unprocessed : 0),
      bulk_failures: listed,
      bulk_failures_more: more,
      bulk_failure_summary: summaryLine || "none",
      ...(typeof job.summary?.outcome_note === "string" ? { bulk_outcome_note: job.summary.outcome_note } : {}),
      job_url: `${appOrigin()}${linkUrl}`,
      ...(downloadPath ? { download_url: `${appOrigin()}${downloadPath}` } : {}),
    },
  };
}

export async function notifyBulkJobFinished(db: Db, job: BulkJobRow): Promise<void> {
  const tdb = getTenantDb(db, job.tenant_id);
  const { message, linkUrl, context } = buildBulkJobContext(job);
  await createNotification(tdb, job.user_id, "bulk_jobs", message, null, linkUrl);
  await sendNotification({
    tenant_id: job.tenant_id,
    event_type: "bulk_job_completed",
    document_id: null,
    recipient_user_ids: [job.user_id],
    context: context as NotificationContext,
  });
}

/**
 * Export jobs keep their own table (export_jobs — the file, its expiry and
 * the download endpoint live there), but their completion is announced
 * through the same notifier as every other bulk job: an in-app notification
 * linking to the export's page (which offers the download) and a
 * bulk_job_completed email listing what was skipped and why.
 */
export async function notifyExportJobFinished(
  db: Db,
  job: {
    id: number; tenant_id: number; requested_by: number; status: string;
    total_items: number; error_message: string | null;
    skipped?: Array<{ document_id: number; reason: string; document_number?: string | null }>;
  },
): Promise<void> {
  const tdb = getTenantDb(db, job.tenant_id);
  const skipped = [...(job.skipped ?? [])];
  const ok = job.status === "complete";
  // Every id in an export was read-authorised for this user when it was
  // queued, so naming the skipped ones back to them discloses nothing.
  const needNumbers = skipped.filter((f) => !f.document_number).slice(0, EMAIL_FAILURE_LIST_CAP).map((f) => f.document_id);
  if (needNumbers.length > 0) {
    const rows = await tdb.all<{ id: number; document_number: string }>(
      `SELECT id, document_number FROM documents WHERE id IN (${needNumbers.map(() => "?").join(",")})`, needNumbers,
    );
    const byId = new Map(rows.map((r) => [Number(r.id), r.document_number]));
    for (const f of skipped) if (!f.document_number) f.document_number = byId.get(f.document_id) ?? null;
  }
  const linkUrl = `/app/exports/${job.id}`;
  const listed = skipped.slice(0, EMAIL_FAILURE_LIST_CAP).map((f) => ({
    document_id: f.document_id,
    document_number: f.document_number ?? null,
    reason: EXPORT_SKIP_COPY[f.reason] ?? f.reason,
  }));
  const more = Math.max(0, skipped.length - listed.length);
  const message = ok
    ? `Export ready: ${job.total_items} document${job.total_items === 1 ? "" : "s"}`
      + (skipped.length > 0 ? `, ${skipped.length} file${skipped.length === 1 ? "" : "s"} skipped.` : ".")
      + " Download it within 24 hours."
    : `Export failed: ${job.error_message ?? "unknown error"}`;
  await createNotification(tdb, job.requested_by, "bulk_jobs", message, null, linkUrl);
  await sendNotification({
    tenant_id: job.tenant_id,
    event_type: "bulk_job_completed",
    document_id: null,
    recipient_user_ids: [job.requested_by],
    context: {
      bulk_job_id: job.id,
      bulk_action: "Export",
      bulk_status: ok ? (skipped.length > 0 ? "completed_with_errors" : "completed") : "failed",
      bulk_total: job.total_items,
      bulk_succeeded: ok ? job.total_items - skipped.length : 0,
      bulk_failed: ok ? skipped.length : job.total_items,
      bulk_failures: listed,
      bulk_failures_more: more,
      bulk_failure_summary: listed.map((f) => `${f.document_number ?? `#${f.document_id}`} — ${f.reason}`).join("; ")
        + (more > 0 ? `; and ${more} more` : "") || "none",
      job_url: `${appOrigin()}${linkUrl}`,
      ...(ok ? { download_url: `${appOrigin()}${linkUrl}` } : {}),
    } as NotificationContext,
  });
}

/** Plain-language export skip reasons (export_jobs note / notification). */
export const EXPORT_SKIP_COPY: Record<string, string> = {
  not_found: "No longer exists.",
  no_asset: "Has no file.",
  file_missing: "Its file could not be read.",
  watermark_pending: "Approved, but its watermarked copy is not ready — the clean original is never exported.",
  document_expired: "Expired — files of expired documents cannot be downloaded.",
  source_download_approval_required: "Source file needs an approved source-download request.",
  designer_source_download_blocked: "Designers can only download source files they uploaded.",
};

/** API projection of a job. `results` are included only when asked for. */
export function bulkJobResponse(job: BulkJobRow, withResults = true): Record<string, unknown> {
  const { params, notification_digest: _digest, ...rest } = job;
  // Underscore-prefixed params (_actor, _temp_dir) are runner bookkeeping:
  // request addresses and server paths are not the API caller's business.
  const publicParams = Object.fromEntries(Object.entries(params).filter(([k]) => !k.startsWith("_")));
  return {
    ...rest,
    action_label: BULK_ACTION_LABELS[job.action] ?? job.action,
    params: publicParams,
    results: withResults ? job.results.map((r) => ({ ...r, reason: r.ok ? null : describeBulkFailure(r) })) : undefined,
  };
}
