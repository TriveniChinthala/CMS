/**
 * Binder lifecycle (migration 113): draft → active ⇄ locked, active ⇄ archived.
 *
 *   draft → active     automatically when the first document is filed
 *                      (activateDraftChain in documentBinder.ts, called by the
 *                      add / move paths), or by activateBinder here.
 *   active ⇄ locked    the existing lock / Create Draft actions
 *                      (binderBinding.ts), which move lifecycle_status with
 *                      locked_at in the same statement. Not duplicated here.
 *   active → archived  archiveBinder: unlocked (itself and every section),
 *   draft → archived   reason required; switches off the filing rules of the
 *                      binder and its sections. A draft (e.g. one created by
 *                      mistake, still empty) may be archived too (L1).
 *   archived → active  restoreBinder: clears the archive fields and switches
 *   archived → draft   back on exactly the rules the archive switched off;
 *                      returns to the status it was archived from
 *                      (archived_from_status, migration 125).
 *
 * Lifecycle actions apply to TOP-LEVEL binders: a section follows the binder
 * it sits in (an archived binder's sections are read-only and hidden with it).
 *
 * Archiving never touches a document: no statement here reads or writes the
 * documents table, document versions or workflow state. Every transition is
 * audited against the binder with writeAudit, as lock / unlock are.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import {
  BinderValidationError,
  assertSubtreeUnlocked,
  binderSubtreeIds,
  getBinder,
  lockingBinder,
  type BinderAuditActor,
  type BinderRow,
} from "./documentBinder.js";

const MAX_ARCHIVE_REASON = 1000;

async function requireTopLevel(tdb: TenantDb, binderId: number): Promise<BinderRow> {
  const binder = await getBinder(tdb, binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  if (binder.parent_binder_id !== null) {
    throw new BinderValidationError("lifecycle_top_level_only", "Sections follow the binder they are in; change the top-level binder instead.");
  }
  return binder;
}

async function audit(
  rawDb: Db,
  actor: BinderAuditActor,
  binderId: number,
  action: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  reason?: string,
): Promise<void> {
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: actor.actorType ?? "user", tenantId: actor.tenantId, module: "documents",
    action, targetType: "document_binders", targetId: binderId,
    ...(reason ? { reason } : {}),
    before, after,
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: actor.source ?? "api",
  }).catch(() => undefined);
}

/** Manual "Activate": draft → active. */
export async function activateBinder(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor, binderId: number,
): Promise<BinderRow> {
  // A section is normally never a draft; one becomes a draft only by being
  // moved out of a draft binder (M10), and may be activated like a top-level one.
  const section = await getBinder(tdb, binderId);
  const binder = section && section.parent_binder_id !== null && section.lifecycle_status === "draft"
    ? section
    : await requireTopLevel(tdb, binderId);
  if (binder.lifecycle_status !== "draft") {
    throw new BinderValidationError("binder_not_draft", "Only a draft binder can be activated.", { lifecycle_status: binder.lifecycle_status });
  }
  const r = await tdb.run(
    "UPDATE document_binders SET lifecycle_status = ? WHERE id = ? AND lifecycle_status = ?",
    ["active", binderId, "draft"],
  );
  if (r.changes === 0) throw new BinderValidationError("binder_not_draft", "Only a draft binder can be activated.");
  await audit(rawDb, actor, binderId, "document.binder.lifecycle_change",
    { lifecycle_status: "draft" }, { lifecycle_status: "active", trigger: "activate" });
  return (await getBinder(tdb, binderId))!;
}

/**
 * active / draft → archived. Refused while the binder or any section in it is locked
 * (409 binder_locked) — archiving a locked binder would silently retire a
 * frozen record; unlock (Create Draft) first.
 */
export async function archiveBinder(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor & { actorId: number },
  opts: { binderId: number; reason: unknown },
): Promise<{ binder: BinderRow; rules_disabled: number }> {
  const reason = typeof opts.reason === "string" ? opts.reason.trim() : "";
  if (!reason) throw new BinderValidationError("reason_required", "A reason is required to archive a binder.");
  if (reason.length > MAX_ARCHIVE_REASON) {
    throw new BinderValidationError("reason_too_long", `The reason must be at most ${MAX_ARCHIVE_REASON} characters.`);
  }
  const binder = await requireTopLevel(tdb, opts.binderId);
  if (binder.lifecycle_status === "archived") {
    throw new BinderValidationError("binder_archived", "This binder is already archived.");
  }
  const locked = await lockingBinder(tdb, opts.binderId);
  if (locked !== null || binder.lifecycle_status === "locked") {
    throw new BinderValidationError(
      "binder_locked",
      "A locked binder cannot be archived. Unlock it (Create Draft) first.",
      { locked_binder_id: locked ?? opts.binderId },
    );
  }
  await assertSubtreeUnlocked(tdb, opts.binderId);
  // A draft is archived as a draft: it stays creator-only while archived
  // (binderAccessPredicate) and Restore makes it a draft again (M10 intact).
  const from = binder.lifecycle_status;
  if (from !== "active" && from !== "draft") {
    throw new BinderValidationError("binder_not_active", "Only an active or draft binder can be archived.", { lifecycle_status: from });
  }

  const r = await tdb.run(
    `UPDATE document_binders
        SET lifecycle_status = ?, archived_at = now(), archived_by = ?, archive_reason = ?, archived_from_status = ?
      WHERE id = ? AND lifecycle_status = ? AND locked_at IS NULL`,
    ["archived", actor.actorId, reason, from, opts.binderId, from],
  );
  if (r.changes === 0) throw new BinderValidationError("binder_not_active", "The binder changed while archiving; reload and try again.");

  // Switch off the filing rules of the binder and every section in it, and
  // remember which ones this archive switched off.
  const scope = await binderSubtreeIds(tdb, opts.binderId);
  const rules = await tdb.run(
    `UPDATE binder_filing_rules SET allow_auto_filing = ?, disabled_by_archive = ?, updated_by = ?, updated_at = now()
      WHERE binder_id IN (${scope.map(() => "?").join(",")}) AND allow_auto_filing = ?`,
    [false, true, actor.actorId, ...scope, true],
  );

  const after = (await getBinder(tdb, opts.binderId))!;
  await audit(rawDb, actor, opts.binderId, "document.binder.archive",
    { lifecycle_status: binder.lifecycle_status },
    { lifecycle_status: "archived", archived_at: after.archived_at, filing_rules_disabled: rules.changes },
    reason);
  return { binder: after, rules_disabled: rules.changes };
}

/**
 * archived → the status it was archived from (active, or draft — L1);
 * switches back on the rules the archive switched off.
 */
export async function restoreBinder(
  tdb: TenantDb, rawDb: Db, actor: BinderAuditActor & { actorId: number }, binderId: number,
): Promise<{ binder: BinderRow; rules_enabled: number }> {
  const binder = await requireTopLevel(tdb, binderId);
  if (binder.lifecycle_status !== "archived") {
    throw new BinderValidationError("binder_not_archived", "Only an archived binder can be restored.", { lifecycle_status: binder.lifecycle_status });
  }
  // NULL: archived before migration 125, which only archived active binders.
  const fromRow = await tdb.get<{ archived_from_status: string | null }>(
    "SELECT archived_from_status FROM document_binders WHERE id = ?", [binderId],
  );
  const to = fromRow?.archived_from_status === "draft" ? "draft" : "active";
  const r = await tdb.run(
    `UPDATE document_binders
        SET lifecycle_status = ?, archived_at = NULL, archived_by = NULL, archive_reason = NULL, archived_from_status = NULL
      WHERE id = ? AND lifecycle_status = ?`,
    [to, binderId, "archived"],
  );
  if (r.changes === 0) throw new BinderValidationError("binder_not_archived", "Only an archived binder can be restored.");
  const scope = await binderSubtreeIds(tdb, binderId);
  const rules = await tdb.run(
    `UPDATE binder_filing_rules SET allow_auto_filing = ?, disabled_by_archive = ?, updated_by = ?, updated_at = now()
      WHERE binder_id IN (${scope.map(() => "?").join(",")}) AND disabled_by_archive = ?`,
    [true, false, actor.actorId, ...scope, true],
  );
  const after = (await getBinder(tdb, binderId))!;
  await audit(rawDb, actor, binderId, "document.binder.restore",
    { lifecycle_status: "archived", archived_at: binder.archived_at, archived_by: binder.archived_by, archive_reason: binder.archive_reason },
    { lifecycle_status: to, filing_rules_enabled: rules.changes });
  return { binder: after, rules_enabled: rules.changes };
}
