/**
 * Bulk-action selection support — Veeva "Bulk Document Actions" parity:
 *
 *   resolveSelection      "select all N matching" — the ids of every document
 *                         matching the list's active filters / search, capped.
 *   calculatePermissions  per action, how many of the selected documents the
 *                         caller may act on, and why not for the rest.
 *   transitionOptions     for Change State: whether the selection shares a
 *                         lifecycle + stage, and the valid target stages.
 *   editableFields        for Edit Fields: the fields common to every selected
 *                         document's content type that may be edited in bulk.
 *
 * Nothing here decides anything on its own. Every answer is computed with the
 * same functions the executors (services/documentBulk.ts, bulkJobs.ts) run
 * per document at execution time — canRead, the legal-hold check, the PATCH
 * gate ladder, listAvailableTransitions (which applies canTransition and the
 * F7 routing conditions), listTransitionCandidates — and those run AGAIN when
 * the job executes. A pre-check can only ever be more pessimistic than the
 * real gate, never a substitute for it.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { externalDesignerCanAccess, getDesignerContext } from "./designer.js";
import {
  canRead,
  isDocumentWithdrawn,
  listAvailableTransitions,
  listTransitionCandidates,
  type DocumentRow,
  type StageRow,
} from "./document.js";
import {
  MAX_ASYNC_BULK_DOCUMENTS,
  NON_BULK_EDITABLE_FIELD_TYPES,
  buildBulkContext,
  precheckArchive,
  precheckTransition,
  precheckUpdate,
  type BulkContext,
  type BulkItemOutcome,
} from "./documentBulk.js";
import { buildVisibilityPredicate, resolveVisibility } from "./documentVisibility.js";
import {
  listCandidateDocumentIds,
  searchDocumentIds,
  SearchUnavailableError,
  type DocumentSearchFilters,
} from "./documentSearch.js";
import { isUnderLegalHold } from "./dam/legal-hold.js";
import { canReassign } from "./taskPriority.js";
import { resolvePickerOptions, type PickerOption } from "./fieldPickerOptions.js";

/** Candidate ids accepted from a client-side filtered list. */
export const MAX_SELECTION_CANDIDATES = 10_000;

// ---------------------------------------------------------------------------
// Readability — canRead plus the external-designer involvement rule, the pair
// the documents list itself applies.
// ---------------------------------------------------------------------------

const designerFlag = new WeakMap<BulkContext, Promise<boolean>>();

export async function canSeeDocument(ctx: BulkContext, doc: DocumentRow): Promise<boolean> {
  if (!(await canRead(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId))) return false;
  // The involvement rule applies to external designers only — the list calls
  // it on exactly that branch (usePredicate === false).
  let isDesigner = designerFlag.get(ctx);
  if (!isDesigner) {
    isDesigner = getDesignerContext(ctx.tdb, ctx.userId).then((c) => c.isExternalDesigner);
    designerFlag.set(ctx, isDesigner);
  }
  if (!(await isDesigner)) return true;
  return externalDesignerCanAccess(ctx.tdb, ctx.effectiveRoleIds, doc, ctx.userId);
}

// ---------------------------------------------------------------------------
// resolveSelection
// ---------------------------------------------------------------------------

/**
 * `filters` — the server-side list (browse, sidebar filters, full-text search
 *             with its facets, binder, sort), resolved with the list's own
 *             WHERE builder: the input carries the same filter set GET
 *             /api/documents takes (parseDocumentListFilters).
 * `ids`     — an explicit candidate list: the server keeps only the ones the
 *             caller can read, in the order given.
 */
export interface ResolveSelectionInput extends Omit<DocumentSearchFilters, "page" | "pageSize"> {
  mode: "filters" | "ids";
  candidateIds?: number[];
  limit?: number;
}

export interface ResolveSelectionResult {
  ids: number[];
  /** Every readable match, even beyond the cap. */
  total: number;
  limit: number;
  capped: boolean;
}

export async function resolveSelection(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: ResolveSelectionInput,
): Promise<ResolveSelectionResult> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? MAX_ASYNC_BULK_DOCUMENTS), 1), MAX_ASYNC_BULK_DOCUMENTS);
  const ctx = await buildBulkContext(rawDb, tenantId, userId);
  const visibility = await resolveVisibility(ctx.tdb, userId, ctx.effectiveRoleIds);

  if (input.mode === "ids") {
    const wanted = Array.from(new Set((input.candidateIds ?? []).filter((n) => Number.isInteger(n) && n > 0)))
      .slice(0, MAX_SELECTION_CANDIDATES);
    if (wanted.length === 0) return { ids: [], total: 0, limit, capped: false };
    let readable: Set<number>;
    if (visibility.usePredicate) {
      const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
      readable = new Set<number>();
      // Chunked so a 10k-id candidate list never becomes one enormous IN list.
      for (let i = 0; i < wanted.length; i += 500) {
        const chunk = wanted.slice(i, i + 500);
        const rows = await ctx.tdb.all<{ id: number }>(
          `SELECT d.id FROM documents d WHERE ${pred} AND d.id IN (${chunk.map(() => "?").join(",")})`,
          [...params, ...chunk],
        );
        for (const r of rows) readable.add(Number(r.id));
      }
    } else {
      readable = new Set<number>();
      for (const id of wanted) {
        const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
        if (doc && (await canSeeDocument(ctx, doc))) readable.add(id);
      }
    }
    const ordered = wanted.filter((id) => readable.has(id));
    return { ids: ordered.slice(0, limit), total: ordered.length, limit, capped: ordered.length > limit };
  }

  const { mode: _mode, candidateIds: _candidates, limit: _limit, ...filters } = input;
  try {
    const { ids, total } = await searchDocumentIds(rawDb, tenantId, visibility, filters, limit);
    return { ids, total, limit, capped: total > limit };
  } catch (e) {
    if (!(e instanceof SearchUnavailableError)) throw e;
    // External designers: the documents list authorises the SQL-filtered
    // candidates one by one for them (their rule has no predicate form), so
    // the selection does exactly the same.
    const candidates = await listCandidateDocumentIds(rawDb, tenantId, userId, filters);
    const ids: number[] = [];
    for (let i = 0; i < candidates.length; i += 500) {
      const chunk = candidates.slice(i, i + 500);
      const rows = await ctx.tdb.all<DocumentRow>(
        `SELECT d.* FROM documents d WHERE d.id IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      );
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      for (const id of chunk) {
        const d = byId.get(id);
        if (d && (await canSeeDocument(ctx, d))) ids.push(id);
      }
    }
    return { ids: ids.slice(0, limit), total: ids.length, limit, capped: ids.length > limit };
  }
}

// ---------------------------------------------------------------------------
// calculatePermissions
// ---------------------------------------------------------------------------

export type PermissionAction =
  | "transition" | "update_fields" | "update_division" | "archive" | "binder_add"
  | "export" | "cart_add" | "legal_hold" | "reassign";

export const PERMISSION_ACTIONS: readonly PermissionAction[] = [
  "transition", "update_fields", "update_division", "archive", "binder_add",
  "export", "cart_add", "legal_hold", "reassign",
];

// ---------------------------------------------------------------------------
// M5: typed confirmation for destructive bulk actions
//
// A destructive bulk request (one that changes the documents themselves:
// state, fields, archive flag, legal-hold membership, task assignee) for MORE
// than BULK_CONFIRM_THRESHOLD documents must carry `confirm_count` equal to
// the number of documents in the request; the routes answer 400
// `confirmation_required` otherwise. Export, Add to cart and Add to binder are
// not destructive — they copy or file the documents without changing them
// (and filing is undone by removing from the binder).
// Internal service callers (createBulkJob) are not subject to the check.
// ---------------------------------------------------------------------------
export const BULK_CONFIRM_THRESHOLD = 25;

export const DESTRUCTIVE_PERMISSION_ACTIONS: readonly PermissionAction[] = [
  "transition", "update_fields", "update_division", "archive", "legal_hold", "reassign",
];

/** The confirm_count a destructive request of `count` documents needs, or null when none is needed. */
export function requiredConfirmCount(count: number): number | null {
  return count > BULK_CONFIRM_THRESHOLD ? count : null;
}

export interface PermissionDocument {
  document_id: number;
  allowed: boolean;
  reason?: string;
  message?: string;
  // Present only for documents the caller can read.
  document_number?: string;
  title?: string;
  object_type_id?: number;
  object_type_name?: string | null;
  lifecycle_id?: number;
  lifecycle_name?: string | null;
  current_stage_id?: number;
  current_stage_name?: string | null;
  created_by?: number;
}

export interface PermissionReport {
  action: PermissionAction;
  total: number;
  allowed: number;
  allowed_ids: number[];
  denied: Record<string, number>;
  documents: PermissionDocument[];
}

interface DocSummaryRow extends DocumentRow {
  object_type_name: string | null;
  lifecycle_name: string | null;
  current_stage_name: string | null;
}

async function loadDoc(tdb: TenantDb, id: number): Promise<DocSummaryRow | undefined> {
  return tdb.get<DocSummaryRow>(
    `SELECT d.*, ot.name AS object_type_name, lc.name AS lifecycle_name, st.name AS current_stage_name
       FROM documents d
       LEFT JOIN object_types ot ON ot.id = d.object_type_id
       LEFT JOIN lifecycles lc ON lc.id = d.lifecycle_id
       LEFT JOIN stages st ON st.id = d.current_stage_id
      WHERE d.id = ?`,
    [id],
  );
}

function describe(doc: DocSummaryRow): Omit<PermissionDocument, "allowed" | "document_id"> {
  return {
    document_number: doc.document_number,
    title: doc.title,
    object_type_id: doc.object_type_id,
    object_type_name: doc.object_type_name,
    lifecycle_id: doc.lifecycle_id,
    lifecycle_name: doc.lifecycle_name,
    current_stage_id: doc.current_stage_id,
    current_stage_name: doc.current_stage_name,
    created_by: doc.created_by,
  };
}

/**
 * The per-document gate for `action`, without writing anything. `null` means
 * the executor's own gates would let this document through (they still run).
 */
async function gateFor(
  ctx: BulkContext,
  action: PermissionAction,
  doc: DocSummaryRow,
  userCanReassign: boolean,
): Promise<BulkItemOutcome | null> {
  switch (action) {
    case "transition":
      return precheckTransition(ctx, doc);
    case "update_fields":
      return precheckUpdate(ctx, doc, { hasData: true, hasDivision: false });
    case "update_division":
      return precheckUpdate(ctx, doc, { hasData: false, hasDivision: true });
    case "archive":
      return precheckArchive(ctx, doc, true);
    case "legal_hold":
      // Tenant-admin only, matching /api/admin/legal-holds. A hold is
      // deliberately NOT blocked by an existing hold or a lock: preserving a
      // record is always allowed.
      return ctx.isAdmin ? null : { document_id: doc.id, ok: false, error: "forbidden", status: 403, message: "Only a tenant admin can manage legal holds." };
    case "reassign": {
      if (!userCanReassign) {
        return { document_id: doc.id, ok: false, error: "not_authorized_to_reassign", status: 403, message: "Only a reviewer-team manager, tenant admin or compliance officer may reassign tasks." };
      }
      if (await isDocumentWithdrawn(ctx.tdb, doc)) return { document_id: doc.id, ok: false, error: "withdrawn", status: 403 };
      if (await isUnderLegalHold(ctx.rawDb, ctx.tenantId, "document", doc.id)) {
        return { document_id: doc.id, ok: false, error: "legal_hold", status: 423, message: "This document is under an active legal hold." };
      }
      return null;
    }
    case "binder_add":
    case "export":
    case "cart_add":
      return null; // readability (checked by the caller) is the whole gate
  }
}

export async function calculatePermissions(
  rawDb: Db,
  tenantId: number,
  userId: number,
  action: PermissionAction,
  documentIds: number[],
): Promise<PermissionReport> {
  const ctx = await buildBulkContext(rawDb, tenantId, userId);
  const userCanReassign = action === "reassign" ? await canReassign(ctx.tdb, userId) : false;
  const report: PermissionReport = {
    action, total: documentIds.length, allowed: 0, allowed_ids: [], denied: {}, documents: [],
  };
  const deny = (entry: PermissionDocument) => {
    const reason = entry.reason ?? "forbidden";
    report.denied[reason] = (report.denied[reason] ?? 0) + 1;
    report.documents.push(entry);
  };
  for (const id of documentIds) {
    const doc = await loadDoc(ctx.tdb, id);
    if (!doc) { deny({ document_id: id, allowed: false, reason: "not_found" }); continue; }
    // A document the caller cannot read is reported by id only — naming it
    // would confirm what it is to someone not entitled to know.
    if (!(await canSeeDocument(ctx, doc))) { deny({ document_id: id, allowed: false, reason: "forbidden" }); continue; }
    const gate = await gateFor(ctx, action, doc, userCanReassign);
    if (gate) {
      deny({ document_id: id, allowed: false, reason: gate.error ?? "forbidden", message: gate.message, ...describe(doc) });
      continue;
    }
    report.allowed += 1;
    report.allowed_ids.push(id);
    report.documents.push({ document_id: id, allowed: true, ...describe(doc) });
  }
  return report;
}

/**
 * M3: does at least one selected document pass the transition pre-check AND
 * offer a transition to `targetStageId`? POST /bulk/transition refuses a job
 * when none does, so the API cannot record a job that can only fail. Stops at
 * the first actionable document; `denied` is complete only when none is.
 * Like every pre-check here it is never a substitute for the per-document gate
 * the job runs.
 */
export async function findActionableForTransition(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentIds: number[],
  targetStageId: number,
): Promise<{ actionable: boolean; denied: Record<string, number> }> {
  const ctx = await buildBulkContext(rawDb, tenantId, userId);
  const denied: Record<string, number> = {};
  const deny = (reason: string) => { denied[reason] = (denied[reason] ?? 0) + 1; };
  for (const id of documentIds) {
    const doc = await loadDoc(ctx.tdb, id);
    if (!doc) { deny("not_found"); continue; }
    if (!(await canSeeDocument(ctx, doc))) { deny("forbidden"); continue; }
    const gate = await precheckTransition(ctx, doc);
    if (gate) { deny(gate.error ?? "forbidden"); continue; }
    if (doc.current_stage_id === targetStageId) { deny("already_in_target_stage"); continue; }
    const available = await listAvailableTransitions(ctx.tdb, userId, doc.id);
    if (!available.some((a) => a.transition.to_stage_id === targetStageId)) { deny("transition_not_available"); continue; }
    return { actionable: true, denied };
  }
  return { actionable: false, denied };
}

// ---------------------------------------------------------------------------
// transitionOptions
// ---------------------------------------------------------------------------

export const ESIGNATURE_BLOCK_MESSAGE =
  "Requires an e-signature — transition these documents individually or through a review meeting.";

export interface TransitionTargetOption {
  to_stage_id: number;
  to_stage_name: string;
  action_types: string[];
  comment_required: boolean;
  esignature_required: boolean;
  issues_approval_code: boolean;
  needs_assignee: boolean;
  candidates: Array<{ id: number; name: string; email: string }>;
  /** Set when this target cannot be used in bulk; the UI shows it disabled. */
  disabled_reason: string | null;
}

export interface TransitionOptionsReport {
  groups: Array<{
    lifecycle_id: number;
    lifecycle_name: string | null;
    stage_id: number;
    stage_name: string | null;
    document_ids: number[];
  }>;
  /** True when every readable selected document is in one lifecycle + stage. */
  shared: boolean;
  unreadable_ids: number[];
  targets: TransitionTargetOption[];
}

export async function transitionOptions(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentIds: number[],
): Promise<TransitionOptionsReport> {
  const ctx = await buildBulkContext(rawDb, tenantId, userId);
  const docs: DocSummaryRow[] = [];
  const unreadable: number[] = [];
  for (const id of documentIds) {
    const doc = await loadDoc(ctx.tdb, id);
    if (!doc || !(await canSeeDocument(ctx, doc))) { unreadable.push(id); continue; }
    docs.push(doc);
  }
  const groupsByKey = new Map<string, TransitionOptionsReport["groups"][number]>();
  for (const d of docs) {
    const key = `${d.lifecycle_id}:${d.current_stage_id}`;
    const g = groupsByKey.get(key) ?? {
      lifecycle_id: d.lifecycle_id, lifecycle_name: d.lifecycle_name,
      stage_id: d.current_stage_id, stage_name: d.current_stage_name, document_ids: [],
    };
    g.document_ids.push(d.id);
    groupsByKey.set(key, g);
  }
  const groups = Array.from(groupsByKey.values()).sort((a, b) => b.document_ids.length - a.document_ids.length);
  const shared = groups.length === 1;
  const report: TransitionOptionsReport = { groups, shared, unreadable_ids: unreadable, targets: [] };
  if (!shared || docs.length === 0) return report;

  // Intersection of listAvailableTransitions across the selection — the same
  // list (canTransition + F7 conditions) the single-document dialog offers.
  type Acc = {
    toStageName: string; actionTypes: Set<string>; comment: boolean; esig: boolean; count: number;
    sendBackOnly: boolean;
  };
  const acc = new Map<number, Acc>();
  for (const d of docs) {
    const available = await listAvailableTransitions(ctx.tdb, userId, d.id);
    const seenHere = new Set<number>();
    for (const a of available) {
      const toId = a.transition.to_stage_id;
      const cur = acc.get(toId) ?? {
        toStageName: a.toStageName, actionTypes: new Set<string>(), comment: false, esig: false, count: 0,
        sendBackOnly: true,
      };
      cur.actionTypes.add(a.transition.action_type);
      if (a.commentRequired) cur.comment = true;
      if (a.esignatureRequired) cur.esig = true;
      if (a.transition.action_type !== "send_back") cur.sendBackOnly = false;
      if (!seenHere.has(toId)) { cur.count += 1; seenHere.add(toId); }
      acc.set(toId, cur);
    }
  }

  for (const [toStageId, a] of acc) {
    if (a.count !== docs.length) continue; // not valid for every document
    const toStage = await ctx.tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [toStageId]);
    if (!toStage) continue;
    const issuesCode = toStage.issues_approval_code === 1;
    const esig = a.esig || toStage.requires_esignature === 1;

    // Assignee: performTransition requires one on a forward move whenever the
    // target stage has eligible candidates for that document. Offer only the
    // people eligible for EVERY document that needs one.
    let needsAssignee = false;
    let candidates: TransitionTargetOption["candidates"] = [];
    if (!a.sendBackOnly && !esig && !issuesCode) {
      let intersection: Map<number, { id: number; name: string; email: string }> | null = null;
      for (const d of docs) {
        const list = await listTransitionCandidates(ctx.tdb, d, toStage.owner_role_id);
        if (list.length === 0) continue;
        needsAssignee = true;
        const here = new Map<number, { id: number; name: string; email: string }>();
        for (const c of list) {
          here.set(c.id, { id: c.id, name: c.name, email: c.email });
          // An active delegate of a candidate is accepted by performTransition too.
          if (c.delegation) here.set(c.delegation.delegate_id, { id: c.delegation.delegate_id, name: c.delegation.delegate_name, email: "" });
        }
        const prev: Map<number, { id: number; name: string; email: string }> | null = intersection;
        if (prev === null) {
          intersection = here;
        } else {
          const kept = new Map<number, { id: number; name: string; email: string }>();
          for (const [id, v] of prev.entries()) if (here.has(id)) kept.set(id, v);
          intersection = kept;
        }
      }
      candidates = intersection ? Array.from(intersection.values()).sort((x, y) => x.name.localeCompare(y.name)) : [];
    }

    let disabled: string | null = null;
    if (esig || issuesCode) disabled = ESIGNATURE_BLOCK_MESSAGE;
    else if (needsAssignee && candidates.length === 0) {
      disabled = "No single assignee is eligible for every selected document at this stage — narrow the selection.";
    }
    report.targets.push({
      to_stage_id: toStageId,
      to_stage_name: toStage.name,
      action_types: Array.from(a.actionTypes),
      comment_required: a.comment,
      esignature_required: esig,
      issues_approval_code: issuesCode,
      needs_assignee: needsAssignee,
      candidates,
      disabled_reason: disabled,
    });
  }
  report.targets.sort((x, y) => x.to_stage_name.localeCompare(y.to_stage_name));
  return report;
}

// ---------------------------------------------------------------------------
// editableFields
// ---------------------------------------------------------------------------

export interface EditableField {
  slug: string;
  name: string;
  field_type: string;
  required: boolean;
  order_index: number;
  config: Record<string, unknown>;
  options?: PickerOption[];
}

export interface EditableFieldsReport {
  object_types: Array<{ id: number; name: string | null; count: number }>;
  fields: EditableField[];
  /** Fields left out because not every content type in the selection has them. */
  excluded_not_shared: string[];
  /** Fields left out because they cannot be edited in bulk (dependent pickers etc.). */
  excluded_not_bulk_editable: string[];
}

export async function editableFields(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentIds: number[],
): Promise<EditableFieldsReport> {
  const ctx = await buildBulkContext(rawDb, tenantId, userId);
  const counts = new Map<number, { name: string | null; count: number }>();
  for (const id of documentIds) {
    const doc = await loadDoc(ctx.tdb, id);
    if (!doc || !(await canSeeDocument(ctx, doc))) continue;
    const c = counts.get(doc.object_type_id) ?? { name: doc.object_type_name, count: 0 };
    c.count += 1;
    counts.set(doc.object_type_id, c);
  }
  const report: EditableFieldsReport = {
    object_types: Array.from(counts.entries()).map(([id, v]) => ({ id, name: v.name, count: v.count })),
    fields: [], excluded_not_shared: [], excluded_not_bulk_editable: [],
  };
  if (counts.size === 0) return report;

  type FieldRow = { slug: string; name: string; field_type: string; required: number; order_index: number; config_json: string };
  const perType: FieldRow[][] = [];
  for (const otId of counts.keys()) {
    perType.push(await ctx.tdb.all<FieldRow>(
      `SELECT slug, name, field_type, required, order_index, config_json FROM field_definitions
        WHERE object_type_id = ? ORDER BY order_index ASC, id ASC`,
      [otId],
    ));
  }
  const first = perType[0]!;
  for (const f of first) {
    // "Common" = same slug AND same field type on every content type in the
    // selection; a same-named field of a different type is a different field.
    const shared = perType.every((list) => list.some((g) => g.slug === f.slug && g.field_type === f.field_type));
    if (!shared) { report.excluded_not_shared.push(f.slug); continue; }
    if (NON_BULK_EDITABLE_FIELD_TYPES.has(f.field_type)) { report.excluded_not_bulk_editable.push(f.slug); continue; }
    let config: Record<string, unknown> = {};
    try { config = JSON.parse(f.config_json ?? "{}") ?? {}; } catch { config = {}; }
    const options = await resolvePickerOptions(ctx.tdb, f.field_type, config);
    // Required if ANY content type in the selection requires it — the Edit
    // Fields dialog uses this to withhold "clear", which the backend would
    // refuse on those documents anyway (Blocker 5, services/requiredFields.ts).
    const required = perType.some((list) => list.some((g) => g.slug === f.slug && g.field_type === f.field_type && !!g.required));
    report.fields.push({
      slug: f.slug, name: f.name, field_type: f.field_type, required,
      order_index: f.order_index, config, ...(options !== null ? { options } : {}),
    });
  }
  for (const list of perType.slice(1)) {
    for (const g of list) {
      if (!first.some((f) => f.slug === g.slug) && !report.excluded_not_shared.includes(g.slug)) {
        report.excluded_not_shared.push(g.slug);
      }
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// reassignOptions — bulk Reassign (same current stage; eligible assignees)
// ---------------------------------------------------------------------------

export interface ReassignOptionsReport {
  groups: Array<{ stage_id: number; stage_name: string | null; lifecycle_name: string | null; document_ids: number[] }>;
  shared: boolean;
  unreadable_ids: number[];
  /** People eligible at the shared stage for EVERY selected document. */
  candidates: Array<{ id: number; name: string; email: string }>;
  can_reassign: boolean;
}

/**
 * The candidate list GET /api/documents/:id/reassign-candidates returns
 * (listTransitionCandidates for the document's current stage), intersected
 * across the selection. Only offered when every readable document shares one
 * current stage; reassignTask re-checks eligibility per document when the
 * job runs.
 */
export async function reassignOptions(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentIds: number[],
): Promise<ReassignOptionsReport> {
  const ctx = await buildBulkContext(rawDb, tenantId, userId);
  const docs: DocSummaryRow[] = [];
  const unreadable: number[] = [];
  for (const id of documentIds) {
    const doc = await loadDoc(ctx.tdb, id);
    if (!doc || !(await canSeeDocument(ctx, doc))) { unreadable.push(id); continue; }
    docs.push(doc);
  }
  const byStage = new Map<number, ReassignOptionsReport["groups"][number]>();
  for (const d of docs) {
    const g = byStage.get(d.current_stage_id) ?? {
      stage_id: d.current_stage_id, stage_name: d.current_stage_name, lifecycle_name: d.lifecycle_name, document_ids: [],
    };
    g.document_ids.push(d.id);
    byStage.set(d.current_stage_id, g);
  }
  const groups = Array.from(byStage.values()).sort((a, b) => b.document_ids.length - a.document_ids.length);
  const report: ReassignOptionsReport = {
    groups, shared: groups.length === 1, unreadable_ids: unreadable, candidates: [],
    can_reassign: await canReassign(ctx.tdb, userId),
  };
  if (!report.shared || docs.length === 0) return report;
  const stage = await ctx.tdb.get<{ owner_role_id: number | null }>(
    "SELECT owner_role_id FROM stages WHERE id = ?", [groups[0]!.stage_id],
  );
  let common: Map<number, { id: number; name: string; email: string }> | null = null;
  for (const d of docs) {
    const list = await listTransitionCandidates(ctx.tdb, d, stage?.owner_role_id ?? null);
    const here = new Map(list.map((c) => [c.id, { id: c.id, name: c.name, email: c.email }]));
    const prev: Map<number, { id: number; name: string; email: string }> | null = common;
    if (prev === null) { common = here; continue; }
    const kept = new Map<number, { id: number; name: string; email: string }>();
    for (const [cid, v] of prev.entries()) if (here.has(cid)) kept.set(cid, v);
    common = kept;
  }
  const finalCommon: Map<number, { id: number; name: string; email: string }> = common ?? new Map();
  report.candidates = Array.from(finalCommon.values()).sort((a, b) => a.name.localeCompare(b.name));
  return report;
}
