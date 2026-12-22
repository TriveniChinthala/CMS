/**
 * Binder version binding, lock / unlock and immutable snapshots
 * (schema: pg-migrations/109_binder_version_binding_lock.sql).
 *
 * Veeva "Setting Version Binding" parity, with deliberate compliance
 * deviations:
 *
 *   - Binding is ONLY ever to a STEADY-STATE (approved) version. Veeva's
 *     "bind to the latest version regardless of state" is not offered and a
 *     request to bind to a draft is refused: a bound binder is a distribution /
 *     submission package, and approved-only distribution applies to it.
 *   - Options: unbind (show latest), bind to latest steady-state (documents
 *     with no steady-state version stay unbound and are reported), bind to a
 *     specific steady-state version (one document only), each with an
 *     "overwrite existing bindings" switch.
 *   - Locking requires EVERY member of the binder (and its sections) to be
 *     bound, re-authentication with the user's password and a reason. It
 *     writes an append-only snapshot and freezes the binder.
 *
 * WHAT A BINDING PINS. The version row (identity, major.minor), its field
 * data (document_versions.data_json) and its FILES: every asset row carries
 * the document version it was uploaded under (assets.document_version_id), so
 * the files "as of" a version are — per asset family — the newest asset row
 * uploaded under that version or an earlier one (filesAsOfVersion). A binding
 * cannot resurrect an asset row that has been deleted, and legacy asset rows
 * with no document_version_id cannot be placed in time; both are reported by
 * the export ("bound_version_file_unavailable") rather than substituted.
 * Document-level metadata that is not versioned in this system (title, brand
 * column, stage) always reflects the current document.
 *
 * VISIBILITY. Binding changes and lock checks only ever NAME documents the
 * caller can read. Members the caller cannot read are never bound or unbound
 * by them; if they block a lock, the caller is told how many, not which.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import {
  BinderValidationError,
  assertBinderUnlocked,
  auditBinderMembership,
  binderSubtreeIds,
  getBinder,
  lockingBinder,
  ancestorChain,
  archivedBinder,
  type BinderAuditActor,
} from "./documentBinder.js";
import { buildVisibilityPredicate, type VisibilityContext } from "./documentVisibility.js";

export type BindingMode = "unbind" | "latest_steady_state" | "specific";
export type BindingScope = "tree" | "section" | "document";

export interface SteadyStateVersion {
  id: number;
  major_version: number;
  minor_version: number;
  version_number: number;
  version_status: "draft" | "steady_state";
  created_at: string;
}

export function versionLabel(major: number | null | undefined, minor: number | null | undefined): string {
  return `${major ?? 0}.${minor ?? 0}`;
}

/** All versions of a document, newest first, flagged bindable (steady_state) or not. */
export async function listDocumentVersionsForBinding(
  tdb: TenantDb,
  documentId: number,
): Promise<Array<SteadyStateVersion & { bindable: boolean; label: string }>> {
  const rows = await tdb.all<SteadyStateVersion>(
    `SELECT id, major_version, minor_version, version_number, version_status, created_at
       FROM document_versions WHERE document_id = ?
      ORDER BY version_number DESC`,
    [documentId],
  );
  return rows.map((r) => ({
    ...r,
    bindable: r.version_status === "steady_state",
    label: versionLabel(r.major_version, r.minor_version),
  }));
}

async function latestSteadyState(tdb: TenantDb, documentId: number): Promise<SteadyStateVersion | null> {
  return (await tdb.get<SteadyStateVersion>(
    `SELECT id, major_version, minor_version, version_number, version_status, created_at
       FROM document_versions
      WHERE document_id = ? AND version_status = 'steady_state'
      ORDER BY version_number DESC LIMIT 1`,
    [documentId],
  )) ?? null;
}

interface MemberRef {
  member_id: number;
  binder_id: number;
  document_id: number;
  document_number: string;
  title: string;
  bound_version_id: number | null;
}

/** Members in `binderIds` the caller can read (predicate), with names. */
async function visibleMembers(
  tdb: TenantDb,
  binderIds: number[],
  visibility: VisibilityContext,
): Promise<MemberRef[]> {
  if (!visibility.usePredicate) {
    throw new BinderValidationError("visibility_predicate_unavailable", "Binder binding is unavailable for this user type.");
  }
  if (binderIds.length === 0) return [];
  const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
  return tdb.all<MemberRef>(
    `SELECT m.id AS member_id, m.binder_id, m.document_id, d.document_number, d.title, m.bound_version_id
       FROM document_binder_members m
       JOIN documents d ON d.id = m.document_id
      WHERE m.binder_id IN (${binderIds.map(() => "?").join(",")}) AND ${pred}
      ORDER BY m.binder_id, m.position, m.id`,
    [...binderIds, ...params],
  );
}

async function rootOf(tdb: TenantDb, binderId: number): Promise<number> {
  const chain = await ancestorChain(tdb, binderId);
  return chain[chain.length - 1] ?? binderId;
}

export interface BindingResult {
  mode: BindingMode;
  scope: BindingScope;
  changed: Array<{ binder_id: number; document_id: number; document_number: string; from_version_id: number | null; to_version_id: number | null; to_label: string | null }>;
  /** Already bound and overwrite was off. */
  kept_existing: number;
  /** No steady-state (approved) version exists — left unbound. */
  no_steady_state: Array<{ document_id: number; document_number: string; title: string }>;
  unchanged: number;
}

/**
 * Set version binding for a scope:
 *   tree     — every member of the whole binder tree `binderId` belongs to
 *   section  — `binderId` and every section beneath it
 *   document — one member (binderId + documentId); the only scope that may
 *              name a specific version
 * Every change is audited per document (on the binder and on the document).
 */
export async function setBinding(
  tdb: TenantDb,
  rawDb: Db,
  actor: BinderAuditActor,
  opts: {
    binderId: number;
    scope: BindingScope;
    mode: BindingMode;
    documentId?: number;
    versionId?: number;
    overwrite: boolean;
    visibility: VisibilityContext;
  },
): Promise<BindingResult> {
  const binder = await getBinder(tdb, opts.binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  if (!["unbind", "latest_steady_state", "specific"].includes(opts.mode)) {
    throw new BinderValidationError("invalid_mode", "Choose unbind, latest steady-state, or a specific version.");
  }
  if (!["tree", "section", "document"].includes(opts.scope)) {
    throw new BinderValidationError("invalid_scope", "Scope must be tree, section or document.");
  }
  if (opts.mode === "specific" && opts.scope !== "document") {
    throw new BinderValidationError("specific_version_needs_document", "A specific version can only be chosen for one document.");
  }

  let binderIds: number[];
  if (opts.scope === "tree") binderIds = await binderSubtreeIds(tdb, await rootOf(tdb, opts.binderId));
  else if (opts.scope === "section") binderIds = await binderSubtreeIds(tdb, opts.binderId);
  else binderIds = [opts.binderId];
  // A lock anywhere in scope freezes it; check every node so nothing inside a
  // locked section can be re-bound through a wider scope.
  for (const id of binderIds) await assertBinderUnlocked(tdb, id);

  let members = await visibleMembers(tdb, binderIds, opts.visibility);
  if (opts.scope === "document") {
    const docId = Number(opts.documentId);
    members = members.filter((m) => m.document_id === docId);
    if (members.length === 0) {
      throw new BinderValidationError("member_not_found", "That document is not filed in this section (or you cannot view it).");
    }
  }

  let pinned: SteadyStateVersion | null = null;
  if (opts.mode === "specific") {
    const v = await tdb.get<SteadyStateVersion & { document_id: number }>(
      `SELECT id, document_id, major_version, minor_version, version_number, version_status, created_at
         FROM document_versions WHERE id = ?`,
      [Number(opts.versionId)],
    );
    if (!v || Number(v.document_id) !== Number(opts.documentId)) {
      throw new BinderValidationError("version_not_found", "That version does not belong to this document.");
    }
    if (v.version_status !== "steady_state") {
      throw new BinderValidationError(
        "version_not_steady_state",
        "Only an approved (steady-state) version can be bound. Draft versions are never bound: a binder distributes approved content only.",
      );
    }
    pinned = v;
  }

  const result: BindingResult = {
    mode: opts.mode, scope: opts.scope, changed: [], kept_existing: 0, no_steady_state: [], unchanged: 0,
  };
  const cache = new Map<number, SteadyStateVersion | null>();
  for (const m of members) {
    let target: SteadyStateVersion | null = null;
    if (opts.mode === "unbind") {
      if (m.bound_version_id === null) { result.unchanged++; continue; }
    } else {
      if (m.bound_version_id !== null && !opts.overwrite) { result.kept_existing++; continue; }
      if (opts.mode === "specific") target = pinned;
      else {
        if (!cache.has(m.document_id)) cache.set(m.document_id, await latestSteadyState(tdb, m.document_id));
        target = cache.get(m.document_id) ?? null;
        if (!target) {
          if (!result.no_steady_state.some((x) => x.document_id === m.document_id)) {
            result.no_steady_state.push({ document_id: m.document_id, document_number: m.document_number, title: m.title });
          }
          continue;
        }
      }
      if (m.bound_version_id === target!.id) { result.unchanged++; continue; }
    }
    const toId = target ? target.id : null;
    await tdb.run("UPDATE document_binder_members SET bound_version_id = ? WHERE id = ?", [toId, m.member_id]);
    const toLabel = target ? versionLabel(target.major_version, target.minor_version) : null;
    result.changed.push({
      binder_id: m.binder_id, document_id: m.document_id, document_number: m.document_number,
      from_version_id: m.bound_version_id, to_version_id: toId, to_label: toLabel,
    });
    await auditBinderMembership(rawDb, actor, {
      action: toId === null ? "document.binder.unbind_version" : "document.binder.bind_version",
      binderId: m.binder_id,
      documentId: m.document_id,
      before: { bound_version_id: m.bound_version_id },
      after: { bound_version_id: toId, version: toLabel, mode: opts.mode, scope: opts.scope, overwrite: opts.overwrite },
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Files as of a version
// ---------------------------------------------------------------------------

export { filesAsOfVersion, type PinnedAssetRow } from "./documentBinder.js";

// ---------------------------------------------------------------------------
// Lock / unlock / snapshots
// ---------------------------------------------------------------------------

export interface SnapshotSection {
  id: number;
  name: string;
  section_number: string | null;
  position: number;
  parent_binder_id: number | null;
  depth: number;
}

export interface SnapshotMember {
  binder_id: number;
  document_id: number;
  document_number: string;
  title: string;
  position: number;
  bound_version_id: number | null;
  version_label: string | null;
  origin?: string;
}

export interface BinderSnapshot {
  binder_id: number;
  name: string;
  version_number: number;
  sections: SnapshotSection[];
  members: SnapshotMember[];
}

/** Full structure of `binderId`'s subtree — every member, regardless of the caller. */
export async function buildSnapshot(tdb: TenantDb, binderId: number): Promise<BinderSnapshot> {
  const binder = await getBinder(tdb, binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  const scope = await binderSubtreeIds(tdb, binderId);
  const rows = await tdb.all<{ id: number; name: string; section_number: string | null; position: number; parent_binder_id: number | null }>(
    `SELECT id, name, section_number, position, parent_binder_id FROM document_binders
      WHERE id IN (${scope.map(() => "?").join(",")}) ORDER BY position, name, id`,
    scope,
  );
  const depth = new Map<number, number>([[binderId, 0]]);
  const sections: SnapshotSection[] = [];
  const visit = (id: number, d: number, guard: Set<number>) => {
    const r = rows.find((x) => x.id === id);
    if (!r || guard.has(id)) return;
    guard.add(id);
    sections.push({ ...r, depth: d });
    depth.set(id, d);
    for (const c of rows.filter((x) => x.parent_binder_id === id)) visit(c.id, d + 1, guard);
  };
  visit(binderId, 0, new Set());
  const members = await tdb.all<SnapshotMember & { bound_major: number | null; bound_minor: number | null }>(
    `SELECT m.binder_id, m.document_id, d.document_number, d.title, m.position, m.bound_version_id, m.origin,
            bv.major_version AS bound_major, bv.minor_version AS bound_minor
       FROM document_binder_members m
       JOIN documents d ON d.id = m.document_id
       LEFT JOIN document_versions bv ON bv.id = m.bound_version_id
      WHERE m.binder_id IN (${scope.map(() => "?").join(",")})
      ORDER BY m.binder_id, m.position, m.id`,
    scope,
  );
  return {
    binder_id: binderId,
    name: binder.name,
    version_number: binder.lock_version,
    sections,
    members: members.map((m) => ({
      binder_id: Number(m.binder_id),
      document_id: Number(m.document_id),
      document_number: m.document_number,
      title: m.title,
      position: Number(m.position),
      bound_version_id: m.bound_version_id === null ? null : Number(m.bound_version_id),
      version_label: m.bound_version_id === null ? null : versionLabel(m.bound_major, m.bound_minor),
      origin: m.origin,
    })),
  };
}

export interface LockOutcome {
  version: { id: number; version_number: number; locked_at: string };
}

/**
 * Lock `binderId`: refuse while any member of its subtree is unbound; record
 * an append-only snapshot; freeze the binder. The caller has already
 * re-authenticated the user and supplied a non-empty reason.
 */
export async function lockBinder(
  tdb: TenantDb,
  rawDb: Db,
  actor: BinderAuditActor,
  opts: { binderId: number; userId: number; reason: string; visibility: VisibilityContext },
): Promise<LockOutcome> {
  const reason = opts.reason.trim();
  if (!reason) throw new BinderValidationError("reason_required", "A reason is required.");
  const binder = await getBinder(tdb, opts.binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  const lockedBy = await lockingBinder(tdb, opts.binderId);
  if (lockedBy !== null) {
    throw new BinderValidationError("binder_locked", "This binder is already locked.", { locked_binder_id: lockedBy });
  }
  // Lifecycle (migration 113): only an ACTIVE binder is locked (active → locked).
  // An archived one must be restored first; a draft one has nothing filed yet.
  const archived = await archivedBinder(tdb, opts.binderId);
  if (archived !== null) {
    throw new BinderValidationError("binder_archived", "This binder is archived. Restore it before locking it.", { archived_binder_id: archived });
  }
  const chain = await ancestorChain(tdb, opts.binderId);
  const draft = await tdb.get<{ id: number }>(
    `SELECT id FROM document_binders WHERE id IN (${chain.map(() => "?").join(",")}) AND lifecycle_status = ? LIMIT 1`,
    [...chain, "draft"],
  );
  if (draft) {
    throw new BinderValidationError("binder_draft", "This binder is still a draft. File a document in it or activate it before locking it.");
  }
  const scope = await binderSubtreeIds(tdb, opts.binderId);
  const unboundAll = await tdb.all<{ document_id: number }>(
    `SELECT DISTINCT document_id FROM document_binder_members
      WHERE binder_id IN (${scope.map(() => "?").join(",")}) AND bound_version_id IS NULL`,
    scope,
  );
  if (unboundAll.length > 0) {
    // Name only the documents the caller can read; count the rest.
    const visible = (await visibleMembers(tdb, scope, opts.visibility)).filter((m) => m.bound_version_id === null);
    const named = Array.from(new Map(visible.map((m) => [m.document_id, m])).values());
    throw new BinderValidationError(
      "unbound_members",
      "Every document must be bound to an approved version before the binder can be locked.",
      {
        documents: named.map((m) => ({ document_id: m.document_id, document_number: m.document_number, title: m.title, binder_id: m.binder_id })),
        hidden_unbound: Math.max(0, unboundAll.length - named.length),
      },
    );
  }
  // A bound version that is somehow no longer steady-state (never expected:
  // steady-state rows are not demoted) would still refuse the lock.
  const stale = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM document_binder_members m
       JOIN document_versions v ON v.id = m.bound_version_id
      WHERE m.binder_id IN (${scope.map(() => "?").join(",")}) AND v.version_status <> 'steady_state'`,
    scope,
  );
  if (Number(stale?.n ?? 0) > 0) {
    throw new BinderValidationError("bound_version_not_steady_state", "A bound version is no longer approved. Re-bind before locking.");
  }

  const snapshot = await buildSnapshot(tdb, opts.binderId);
  const res = await tdb.run(
    `INSERT INTO binder_versions (binder_id, version_number, state, snapshot_json, locked_by, reason)
     VALUES (?, ?, 'locked', ?, ?, ?)`,
    [opts.binderId, binder.lock_version, JSON.stringify(snapshot), opts.userId, reason],
  );
  const versionId = Number(res.lastInsertRowid);
  // lifecycle_status moves with locked_at in the same statement (migration 113).
  await tdb.run(
    "UPDATE document_binders SET locked_at = now(), locked_by = ?, lifecycle_status = ? WHERE id = ?",
    [opts.userId, "locked", opts.binderId],
  );
  const row = (await tdb.get<{ locked_at: string }>("SELECT locked_at FROM binder_versions WHERE id = ?", [versionId]))!;
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.lock", targetType: "document_binders", targetId: opts.binderId,
    reason,
    after: {
      binder_version_id: versionId, version_number: binder.lock_version,
      members: snapshot.members.length, sections: snapshot.sections.length, reauthenticated: true,
    },
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return { version: { id: versionId, version_number: binder.lock_version, locked_at: row.locked_at } };
}

/**
 * Create Draft: unlock `binderId` (it must itself be the locked binder, not a
 * section of one), advance the working version counter. The snapshot is
 * untouched — binder_versions is append-only.
 */
export async function unlockBinder(
  tdb: TenantDb,
  rawDb: Db,
  actor: BinderAuditActor,
  opts: { binderId: number; reason: string },
): Promise<{ lock_version: number }> {
  const reason = opts.reason.trim();
  if (!reason) throw new BinderValidationError("reason_required", "A reason is required.");
  const binder = await getBinder(tdb, opts.binderId);
  if (!binder) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  if (!binder.locked_at) {
    const governing = await lockingBinder(tdb, opts.binderId);
    if (governing !== null) {
      throw new BinderValidationError("locked_by_ancestor", "This section is locked by the binder above it; unlock that binder.", { locked_binder_id: governing });
    }
    throw new BinderValidationError("binder_not_locked", "This binder is not locked.");
  }
  const next = binder.lock_version + 1;
  await tdb.run(
    "UPDATE document_binders SET locked_at = NULL, locked_by = NULL, lock_version = ?, lifecycle_status = ? WHERE id = ?",
    [next, "active", opts.binderId],
  );
  await writeAudit(rawDb, {
    actorId: actor.actorId, actorType: "user", tenantId: actor.tenantId, module: "documents",
    action: "document.binder.unlock", targetType: "document_binders", targetId: opts.binderId,
    reason,
    before: { locked_at: binder.locked_at, lock_version: binder.lock_version },
    after: { lock_version: next, reauthenticated: true },
    ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null, source: "api",
  }).catch(() => undefined);
  return { lock_version: next };
}

export interface BinderVersionRow {
  id: number;
  binder_id: number;
  version_number: number;
  state: string;
  locked_by: number;
  locked_by_name: string | null;
  locked_at: string;
  reason: string;
  member_count: number;
}

export async function listBinderVersions(tdb: TenantDb, binderId: number): Promise<BinderVersionRow[]> {
  const rows = await tdb.all<BinderVersionRow & { snapshot_json: BinderSnapshot }>(
    `SELECT bv.id, bv.binder_id, bv.version_number, bv.state, bv.locked_by, u.name AS locked_by_name,
            bv.locked_at, bv.reason, bv.snapshot_json
       FROM binder_versions bv
       LEFT JOIN users u ON u.id = bv.locked_by
      WHERE bv.binder_id = ?
      ORDER BY bv.version_number DESC`,
    [binderId],
  );
  return rows.map(({ snapshot_json, ...r }) => ({
    ...r,
    member_count: Array.isArray(snapshot_json?.members) ? snapshot_json.members.length : 0,
  }));
}

/**
 * One snapshot, filtered for the viewer: sections are shown as recorded;
 * members are shown only when the viewer can read the document TODAY
 * (the snapshot records every member, but reading it is still a read of each
 * document's number and title). `hidden_members` counts the rest.
 */
export async function getBinderVersion(
  tdb: TenantDb,
  binderId: number,
  versionId: number,
  visibility: VisibilityContext,
): Promise<{ version: BinderVersionRow; snapshot: BinderSnapshot; hidden_members: number }> {
  const row = await tdb.get<BinderVersionRow & { snapshot_json: BinderSnapshot }>(
    `SELECT bv.id, bv.binder_id, bv.version_number, bv.state, bv.locked_by, u.name AS locked_by_name,
            bv.locked_at, bv.reason, bv.snapshot_json
       FROM binder_versions bv
       LEFT JOIN users u ON u.id = bv.locked_by
      WHERE bv.id = ? AND bv.binder_id = ?`,
    [versionId, binderId],
  );
  if (!row) throw new BinderValidationError("version_not_found", "That binder version does not exist.");
  if (!visibility.usePredicate) {
    throw new BinderValidationError("visibility_predicate_unavailable", "Unavailable for this user type.");
  }
  const { snapshot_json: snap, ...version } = row;
  const ids = Array.from(new Set((snap.members ?? []).map((m) => m.document_id)));
  let readable = new Set<number>();
  if (ids.length > 0) {
    const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
    const rows = await tdb.all<{ id: number }>(
      `SELECT d.id FROM documents d WHERE d.id IN (${ids.map(() => "?").join(",")}) AND ${pred}`,
      [...ids, ...params],
    );
    readable = new Set(rows.map((r) => Number(r.id)));
  }
  const members = (snap.members ?? []).filter((m) => readable.has(m.document_id));
  return {
    version: { ...version, member_count: (snap.members ?? []).length },
    snapshot: { ...snap, members },
    hidden_members: (snap.members ?? []).length - members.length,
  };
}

/** Binding map for a binder subtree: `${binder_id}:${document_id}` → bound version id. */
export async function bindingMap(tdb: TenantDb, binderIds: number[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (binderIds.length === 0) return out;
  const rows = await tdb.all<{ binder_id: number; document_id: number; bound_version_id: number | null }>(
    `SELECT binder_id, document_id, bound_version_id FROM document_binder_members
      WHERE binder_id IN (${binderIds.map(() => "?").join(",")})`,
    binderIds,
  );
  for (const r of rows) out.set(`${r.binder_id}:${r.document_id}`, r.bound_version_id === null ? null : Number(r.bound_version_id));
  return out;
}
