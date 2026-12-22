/**
 * Document binders / folders — Roadmap #15
 * (schema: pg-migrations/065_document_binders.sql, 108_binder_sections_ordering.sql)
 *
 * A binder is a nestable container; a document may be filed in any number of
 * binders. A nested binder is a SECTION of its parent (Veeva's binder model):
 * it carries an optional section number, an explicit sibling position and,
 * like every binder, context defaults (brand / molecule / therapy area /
 * country) used to pre-fill documents created inside it.
 *
 * Everything in this module goes through the ordinary `TenantDb` wrapper, so
 * tenant scoping is injected by the SQL rewriter rather than hand-written. The
 * recursive subtree query (binderSubtreeIds) was verified to survive that
 * rewriter: both the anchor and the recursive branch of the CTE receive their
 * own tenant predicate (see tests/documentBinders.test.ts).
 *
 * AUTHORIZATION. There is deliberately NO binder-specific visibility rule.
 * A binder is a filing label, not a grant: whether you may see a document is
 * decided by canRead / buildVisibilityPredicate in services/document.ts and
 * services/documentVisibility.ts, exactly as on every other read surface. This
 * module calls into those, and never re-implements them:
 *
 *   - every listing / count filters member documents with
 *     buildVisibilityPredicate, so a binder can never surface — or count — a
 *     document the caller could not have opened directly;
 *   - addDocumentToBinder() and moveDocumentBetweenBinders() refuse with
 *     `document_not_readable` unless canRead() says yes, so nobody can file
 *     away — and thereby advertise the existence of — a document they cannot
 *     read.
 *
 * LEGAL HOLD. Filing and unfiling a document that is under a legal hold is
 * deliberately ALLOWED. A binder membership is a label about the document, not
 * a change to its content, versions, lifecycle or retention, and a hold exists
 * to preserve exactly those. (Holds keep blocking edits, transitions, archive
 * and delete, unchanged.)
 *
 * BINDER VISIBILITY (migration 112). A binder may be narrowed to a division
 * or made private (see resolveBinderAccess below). That filter decides which
 * binders — names, structure — a user sees at all; it is applied on top of,
 * never instead of, the document-level rules above, so it can only ever hide
 * more. A section is visible only when it and every binder above it are.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountryCode } from "../lib/countryCodes.js";
import { writeAudit } from "./audit.js";
import { canRead, divisionMembershipForUser, hasTenantAdminRole, type DocumentRow } from "./document.js";
import {
  buildVisibilityPredicate,
  type VisibilityContext,
} from "./documentVisibility.js";

export const MAX_BINDER_NAME_LENGTH = 120;
export const MAX_SECTION_NUMBER_LENGTH = 20;

/**
 * Depth cap. Not a storage limit — it is what stops a pathological tree from
 * turning every ancestor walk into an unbounded query loop, and it keeps the
 * recursive UI component from rendering something nobody can navigate. The
 * recursive CTE below is bounded by it too, so even a cycle written straight
 * into the table by hand cannot make a query run forever.
 */
export const MAX_BINDER_DEPTH = 10;

/** Documents per page in a section listing and in the multi-document viewer. */
export const BINDER_SECTION_PAGE_SIZE = 50;
export const BINDER_VIEWER_PAGE_SIZE = 25;

export interface BinderRow {
  id: number;
  name: string;
  parent_binder_id: number | null;
  created_by: number;
  created_at: string;
  section_number: string | null;
  position: number;
  show_section_numbers: boolean;
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  target_country: string | null;
  thumbnail_document_id: number | null;
  /** Set while the binder is locked (migration 109). */
  locked_at: string | null;
  locked_by: number | null;
  /** The working version number; a lock snapshots it, an unlock advances it. */
  lock_version: number;
  /** Last auto-filing refresh (migration 110). */
  last_auto_filed_at: string | null;
  last_auto_filed_by: number | null;
  /** Who may see the binder itself (migration 112). */
  visibility_scope: BinderVisibilityScope;
  /** Lifecycle (migration 113): draft → active ⇄ locked, active ⇄ archived. */
  lifecycle_status: BinderLifecycleStatus;
  archived_at: string | null;
  archived_by: number | null;
  archive_reason: string | null;
}

export const BINDER_LIFECYCLE_STATUSES = ["draft", "active", "locked", "archived"] as const;
export type BinderLifecycleStatus = (typeof BINDER_LIFECYCLE_STATUSES)[number];

export const BINDER_VISIBILITY_SCOPES = ["tenant", "division", "private"] as const;
export type BinderVisibilityScope = (typeof BINDER_VISIBILITY_SCOPES)[number];

/** Columns every binder read returns — one list so the shape cannot drift. */
export const BINDER_COLUMNS =
  "id, name, parent_binder_id, created_by, created_at, section_number, position, show_section_numbers, "
  + "brand_id, molecule_id, therapy_area_id, target_country, thumbnail_document_id, "
  + "locked_at, locked_by, lock_version, last_auto_filed_at, last_auto_filed_by, visibility_scope, "
  + "lifecycle_status, archived_at, archived_by, archive_reason";

/** Qualified variant for queries that join. */
function binderColumns(alias: string): string {
  return BINDER_COLUMNS.split(", ").map((c) => `${alias}.${c}`).join(", ");
}

const BINDER_ORDER = "position ASC, name ASC, id ASC";

export interface BinderWithCounts extends BinderRow {
  /** Immediate sub-binders. Not a recursive total. */
  child_binder_count: number;
  /**
   * DIRECT member documents the CALLER may read — not the raw row count. A
   * count the caller cannot account for by opening the binder would itself
   * leak the existence of documents they have no read path to.
   */
  document_count: number;
  /** Distinct caller-visible documents in this binder AND every descendant. */
  document_count_recursive: number;
}

export class BinderValidationError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
    this.name = "BinderValidationError";
  }
}

// ---------------------------------------------------------------------------
// Input normalisation
// ---------------------------------------------------------------------------

/**
 * True for the unique-index violation a concurrent create, rename or move hits
 * when another request took the same sibling name between our check and our
 * write (migration 116). The app check catches every non-racing case first.
 */
export function isSiblingNameClash(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string };
  return err?.code === "23505" && /^idx_document_binders_unique_(child|root)_name/.test(err.constraint ?? "");
}

export function normaliseBinderName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) {
    throw new BinderValidationError("name_required", "A binder name is required.");
  }
  if (name.length > MAX_BINDER_NAME_LENGTH) {
    throw new BinderValidationError(
      "name_too_long",
      `A binder name may be at most ${MAX_BINDER_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

/** `null` means "at the root". Anything that is not a positive integer is rejected. */
export function normaliseParentId(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new BinderValidationError("invalid_parent", "Invalid parent binder.");
  }
  return n;
}

/** Section numbers are free text (1, 1.2, A.3); blank clears. */
export function normaliseSectionNumber(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new BinderValidationError("invalid_section_number", "Invalid section number.");
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > MAX_SECTION_NUMBER_LENGTH) {
    throw new BinderValidationError(
      "invalid_section_number",
      `A section number may be at most ${MAX_SECTION_NUMBER_LENGTH} characters.`,
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(s)) {
    throw new BinderValidationError("invalid_section_number", "Invalid section number.");
  }
  return s;
}

function optionalId(raw: unknown, code: string): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new BinderValidationError(code, "Invalid value.");
  return n;
}

/** ISO-style country code (IN or IND …), folded onto the canonical code (lib/countryCodes.ts). */
export function normaliseCountryCode(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim().toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(s)) {
    throw new BinderValidationError("invalid_country", "Country must be a 2- or 3-letter country code.");
  }
  // M13 — either ISO spelling is accepted; the canonical code is stored.
  return canonicalCountryCode(s) ?? s;
}

// ---------------------------------------------------------------------------
// Binder visibility (migration 112)
//
// A binder row is visible to a caller when
//   - the caller is a tenant admin (the same direct user_roles 'tenant-admin'
//     bypass getDivisionScopeForUser uses), or
//   - visibility_scope = 'tenant', or
//   - the caller created it (private and division binders), or
//   - visibility_scope = 'division' and the binder's brand belongs, through
//     division_brands, to one of the caller's divisions.
// The caller's divisions are the document division scope's own set —
// user_divisions plus the shared Common division.
//
// When tenant_settings.enforce_division_scope is OFF, getDivisionScopeForUser
// answers "unrestricted" for documents. A division-only binder is NOT widened
// to everyone in that case (that would silently ignore the author's choice),
// and it is not hidden from everyone either: it is visible to the users who
// share its brand through ANY of their division memberships (the same
// user_divisions + Common set), plus its creator and tenant admins. With the
// flag ON the set is exactly what getDivisionScopeForUser returns.
//
// This only ever narrows: every content listing still filters documents with
// buildVisibilityPredicate / canRead exactly as before.
//
// LIFECYCLE (migration 113) is layered into the SAME rule: a 'draft' binder is
// seen only by its creator (and tenant admins, through the bypass), whatever
// its visibility scope — and so is a binder archived while it was a draft
// (archived_from_status, migration 125). 'archived' is not otherwise a visibility rule — an archived
// binder stays reachable by a direct link (to read or restore it) and is left
// out of the default listings by listVisibleBinders instead.
// ---------------------------------------------------------------------------

export interface BinderAccess {
  userId: number;
  /** Tenant admins see every binder. */
  bypass: boolean;
  /** The caller's divisions (+ Common) for 'division' binders. */
  divisionIds: number[];
}

export async function resolveBinderAccess(tdb: TenantDb, userId: number): Promise<BinderAccess> {
  if (await hasTenantAdminRole(tdb, userId)) return { userId, bypass: true, divisionIds: [] };
  return { userId, bypass: false, divisionIds: await divisionMembershipForUser(tdb, userId) };
}

/**
 * SQL form of the per-row rule for binder alias `alias`. Literals are bound as
 * parameters (the tenant rewriter mangles some quoted-literal comparisons).
 */
export function binderAccessPredicate(access: BinderAccess, alias = "b"): { sql: string; params: unknown[] } {
  if (access.bypass) return { sql: "(1=1)", params: [] };
  const params: unknown[] = ["tenant", access.userId];
  let division = "";
  if (access.divisionIds.length > 0) {
    division = ` OR (${alias}.visibility_scope = ? AND ${alias}.brand_id IN (
        SELECT dvb.brand_id FROM division_brands dvb WHERE dvb.division_id IN (${access.divisionIds.map(() => "?").join(",")})))`;
    params.push("division", ...access.divisionIds);
  }
  // A draft archived as a draft (L1, migration 125) stays creator-only.
  params.push("draft", "draft", access.userId);
  return {
    sql: `((${alias}.visibility_scope = ? OR ${alias}.created_by = ?${division}) AND ((${alias}.lifecycle_status <> ? AND (${alias}.archived_from_status IS NULL OR ${alias}.archived_from_status <> ?)) OR ${alias}.created_by = ?))`,
    params,
  };
}

/**
 * True when `binderId` exists but the caller may not see it (itself or any
 * binder above it fails the rule). A binder that does not exist answers
 * false, so callers keep their own "not found" handling.
 */
export async function binderHiddenFrom(tdb: TenantDb, access: BinderAccess, binderId: number): Promise<boolean> {
  if (access.bypass) return false;
  if (!(await getBinder(tdb, binderId))) return false;
  const chain = await ancestorChain(tdb, binderId);
  const { sql, params } = binderAccessPredicate(access, "b");
  const row = await tdb.get<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM document_binders b
      WHERE b.id IN (${chain.map(() => "?").join(",")}) AND ${sql}`,
    [...chain, ...params],
  );
  return Number(row?.n ?? 0) < chain.length;
}

/** Refuse (404, indistinguishable from "does not exist") a binder the caller may not see. */
export async function assertBinderVisible(tdb: TenantDb, access: BinderAccess, binderId: number): Promise<void> {
  if (await binderHiddenFrom(tdb, access, binderId)) {
    throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  }
}

/**
 * Keep only rows whose every ancestor is also in `rows` — a section under a
 * binder the caller may not see is hidden with it. Bounded walk.
 */
export function pruneOrphanedSections<T extends { id: number; parent_binder_id: number | null }>(rows: T[], rootId: number | null = null): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return rows.filter((r) => {
    let cur: T | undefined = r;
    for (let i = 0; cur && i <= MAX_BINDER_DEPTH + 1; i++) {
      if (cur.id === rootId || cur.parent_binder_id === null) return true;
      cur = byId.get(cur.parent_binder_id);
    }
    return false;
  });
}

/**
 * Every binder the caller may see, flat, in tree order (the tree panel, the
 * binder list page, global search, move dialogs). Archived binders — and the
 * sections inside them — are left out unless `includeArchived` (the "Show
 * archived" toggle).
 */
export async function listVisibleBinders(
  tdb: TenantDb,
  access: BinderAccess,
  opts: { includeArchived?: boolean } = {},
): Promise<BinderRow[]> {
  const { sql, params } = binderAccessPredicate(access, "b");
  const archived = opts.includeArchived ? "" : " AND b.lifecycle_status <> ?";
  const rows = await tdb.all<BinderRow>(
    `SELECT ${binderColumns("b")} FROM document_binders b WHERE ${sql}${archived} ORDER BY b.position ASC, b.name ASC, b.id ASC`,
    opts.includeArchived ? params : [...params, "archived"],
  );
  return pruneOrphanedSections(rows);
}

/** True for the query-string forms of "include archived binders". */
export function parseIncludeArchived(raw: unknown): boolean {
  return raw === "1" || raw === "true";
}

export function normaliseVisibilityScope(raw: unknown): BinderVisibilityScope {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!(BINDER_VISIBILITY_SCOPES as readonly string[]).includes(v)) {
    throw new BinderValidationError("invalid_visibility_scope", "Visibility must be tenant, division or private.");
  }
  return v as BinderVisibilityScope;
}

/**
 * Change who may see a binder. Only its creator or a tenant admin may do it
 * (otherwise anyone could hide a colleague's binder from everyone) — or a
 * caller the route has already cleared as a binder manager
 * (services/binderPermissions.ts: owner of the binder tree or a
 * `binders.manage` holder), passed as `canManage`. A division-only binder
 * needs a brand — the brand is what maps it to divisions.
 */
export async function setBinderVisibility(
  tdb: TenantDb,
  binderId: number,
  access: BinderAccess,
  input: { scope: unknown; brandId?: unknown },
  opts: { canManage?: boolean } = {},
): Promise<{ before: BinderRow; after: BinderRow }> {
  const before = await requireBinder(tdb, binderId);
  if (!access.bypass && !opts.canManage && before.created_by !== access.userId) {
    throw new BinderValidationError("visibility_change_forbidden", "Only the binder's creator or a tenant admin can change who sees it.");
  }
  const scope = normaliseVisibilityScope(input.scope);
  let brandId = before.brand_id;
  if (input.brandId !== undefined) {
    brandId = (await validateContextDefaults(tdb, { brandId: input.brandId as number | null })).brand_id;
    // The brand is a context default, frozen by a lock like the other
    // settings. Visibility alone is access metadata and may change while locked.
    if (brandId !== before.brand_id) await assertBinderUnlocked(tdb, binderId);
  }
  if (scope === "division" && brandId === null) {
    throw new BinderValidationError("brand_required", "Choose a brand: a division-only binder is shared with the divisions that brand belongs to.");
  }
  await tdb.run("UPDATE document_binders SET visibility_scope = ?, brand_id = ? WHERE id = ?", [scope, brandId, binderId]);
  return { before, after: (await getBinder(tdb, binderId))! };
}

// ---------------------------------------------------------------------------
// Section scope (tracker M10)
//
// At runtime a section is visible only when it AND every binder above it pass
// the rule, so its effective audience is the intersection along the chain.
// The section's own stored scope must still never be wider than that: it is
// all that is left once the section is moved out from under its ancestors.
//
//   - Create: a section inherits the narrowest scope its parent chain imposes
//     (with that brand, for a division scope) unless it asks for an
//     equal-or-narrower one. Asking for a wider one is refused (400
//     section_scope_wider_than_parent). When no single stored scope expresses
//     the chain (division binders of unrelated brands, or someone else's
//     private binder above), the default falls back to 'private'.
//   - Move: before re-parenting, the binder's effective scope is written onto
//     the binder itself (and a draft ancestor it leaves makes it a draft —
//     see materialiseEffectiveVisibility). Its sections keep it as their ancestor, so their own
//     effective audience can only shrink, and a later move of one of them
//     materialises again. When the effective scope cannot be stored on one row
//     without widening it, the move is refused (409 binder_move_would_widen):
//     change the binder's visibility explicitly first — that is the
//     visibility endpoint, the only way to widen.
//
// "Narrower" for division scopes compares the divisions each brand belongs to
// (division_brands); a brand in the Common division is seen by everyone.
// ---------------------------------------------------------------------------

interface ScopeRow { id: number; visibility_scope: BinderVisibilityScope; brand_id: number | null; created_by: number }

/** Every division the brand belongs to; `everyone` when one is Common. */
async function brandDivisions(tdb: TenantDb, brandId: number): Promise<{ ids: Set<number>; everyone: boolean }> {
  const rows = await tdb.all<{ division_id: number }>("SELECT division_id FROM division_brands WHERE brand_id = ?", [brandId]);
  const ids = new Set(rows.map((r) => Number(r.division_id)));
  const common = await tdb.get<{ id: number }>("SELECT id FROM divisions WHERE slug = 'common'", []);
  return { ids, everyone: !!common && ids.has(Number(common.id)) };
}

/** True when a division binder of brand `inner` reaches no one a division binder of `outer` does not. */
async function brandWithin(tdb: TenantDb, inner: number, outer: number): Promise<boolean> {
  if (inner === outer) return true;
  const o = await brandDivisions(tdb, outer);
  if (o.everyone) return true;
  const i = await brandDivisions(tdb, inner);
  if (i.everyone) return false;
  for (const d of i.ids) if (!o.ids.has(d)) return false;
  return true;
}

/** The rows among `ids` that narrow visibility (anything but 'tenant'). */
async function restrictingRows(tdb: TenantDb, ids: number[]): Promise<ScopeRow[]> {
  if (ids.length === 0) return [];
  const rows = await tdb.all<ScopeRow>(
    `SELECT id, visibility_scope, brand_id, created_by FROM document_binders
      WHERE id IN (${ids.map(() => "?").join(",")}) AND visibility_scope <> ?`,
    [...ids, "tenant"],
  );
  return rows.map((r) => ({
    id: Number(r.id), visibility_scope: r.visibility_scope,
    brand_id: r.brand_id === null ? null : Number(r.brand_id), created_by: Number(r.created_by),
  }));
}

/**
 * The narrowest (scope, brand) one row created by `createdBy` can store that
 * is no wider than every row of `restrictions` together. `ownBrand` is kept
 * when it fits. null when no single row can express it without widening.
 */
async function storableScope(
  tdb: TenantDb,
  restrictions: ScopeRow[],
  createdBy: number,
  ownBrand: number | null,
): Promise<{ scope: BinderVisibilityScope; brandId: number | null } | null> {
  if (restrictions.length === 0) return { scope: "tenant", brandId: ownBrand };
  // A division row without a brand reaches only its creator (and admins), like a private one.
  const creatorOnly = restrictions.filter((r) => r.visibility_scope === "private" || r.brand_id === null);
  if (creatorOnly.length > 0) {
    return creatorOnly.every((r) => r.created_by === createdBy) ? { scope: "private", brandId: ownBrand } : null;
  }
  const brands = Array.from(new Set(restrictions.map((r) => r.brand_id as number)));
  const candidates = ownBrand !== null ? [ownBrand] : brands;
  for (const cand of candidates) {
    let fits = true;
    for (const b of brands) if (!(await brandWithin(tdb, cand, b))) { fits = false; break; }
    if (fits) return { scope: "division", brandId: cand };
  }
  return null;
}

/** Refuse an explicitly requested section scope wider than its parent chain allows. */
async function assertSectionScopeWithin(
  tdb: TenantDb,
  restrictions: ScopeRow[],
  scope: BinderVisibilityScope,
  brandId: number | null,
): Promise<void> {
  if (restrictions.length === 0 || scope === "private") return;
  let ok = false;
  if (scope === "division" && brandId !== null && restrictions.every((r) => r.visibility_scope === "division" && r.brand_id !== null)) {
    ok = true;
    for (const r of restrictions) if (!(await brandWithin(tdb, brandId, r.brand_id as number))) { ok = false; break; }
  }
  if (!ok) {
    throw new BinderValidationError(
      "section_scope_wider_than_parent",
      "A section cannot be visible to more people than the binder it is in. Leave visibility unset to inherit it, or choose a narrower one.",
    );
  }
}

const moveWouldWiden = () => new BinderValidationError(
  "binder_move_would_widen",
  "Moving this binder would make it visible to people who cannot see it now. Change its visibility first, then move it.",
);

/**
 * Write `binder`'s effective visibility onto the binder itself before it is
 * re-parented under `newParentId`, so leaving its ancestors never widens who
 * sees it. Everything is checked before anything is written; refuses (409
 * binder_move_would_widen) when no stored value can express it.
 *
 *   - Scope: its own scope narrowed by every binder above it (storableScope).
 *     Refused too when the binder's own creator cannot see it today, since
 *     every stored scope lets the creator in.
 *   - Draft (migration 113): a draft binder is seen only by its creator, and
 *     that rule is per row like the scope one. When a draft ancestor the
 *     binder is LEAVING (one not above the new parent) hides it today, the
 *     binder itself becomes a draft. Carried as lifecycle_status, not as a
 *     private scope, so it ends the way any draft does: the first document
 *     filed in it (activateDraftChain) or Activate makes it active, with its
 *     scope intact. Possible only when the binder and every such draft share
 *     a creator, and only for an 'active' binder (an archived or locked one
 *     would lose that state); otherwise refused.
 */
async function materialiseEffectiveVisibility(tdb: TenantDb, binder: BinderRow, newParentId: number | null): Promise<void> {
  const chain = await ancestorChain(tdb, binder.id);
  const restrictions = await restrictingRows(tdb, chain);
  const target = await storableScope(tdb, restrictions, binder.created_by, binder.brand_id);
  if (!target) throw moveWouldWiden();
  const scopeChanges = target.scope !== binder.visibility_scope || target.brandId !== binder.brand_id;

  const staying = new Set(newParentId === null ? [] : await ancestorChain(tdb, newParentId));
  const leaving = chain.slice(1).filter((id) => !staying.has(id));
  const drafts = leaving.length === 0 ? [] : await tdb.all<{ id: number; created_by: number }>(
    `SELECT id, created_by FROM document_binders WHERE id IN (${leaving.map(() => "?").join(",")}) AND lifecycle_status = ?`,
    [...leaving, "draft"],
  );
  const makeDraft = drafts.length > 0 && binder.lifecycle_status !== "draft";
  if (makeDraft && (binder.lifecycle_status !== "active" || drafts.some((d) => Number(d.created_by) !== binder.created_by))) {
    throw moveWouldWiden();
  }

  if (scopeChanges && (await binderHiddenFrom(tdb, await resolveBinderAccess(tdb, binder.created_by), binder.id))) throw moveWouldWiden();
  if (scopeChanges) {
    await tdb.run("UPDATE document_binders SET visibility_scope = ?, brand_id = ? WHERE id = ?", [target.scope, target.brandId, binder.id]);
  }
  if (makeDraft) {
    await tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ? AND lifecycle_status = ?", ["draft", binder.id, "active"]);
  }
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

export async function getBinder(tdb: TenantDb, id: number): Promise<BinderRow | null> {
  return (
    (await tdb.get<BinderRow>(
      `SELECT ${BINDER_COLUMNS} FROM document_binders WHERE id = ?`,
      [id],
    )) ?? null
  );
}

async function requireBinder(tdb: TenantDb, id: number): Promise<BinderRow> {
  const b = await getBinder(tdb, id);
  if (!b) throw new BinderValidationError("binder_not_found", "That binder does not exist.");
  return b;
}

/**
 * Ids of `binderId` and every binder above it, nearest first.
 *
 * The loop is bounded by MAX_BINDER_DEPTH + 1 AND by a visited set. The depth
 * cap alone would be enough for trees this code created, but a cycle already
 * present in the data (from a direct SQL edit, or a bug this function is meant
 * to catch) must not spin: the visited set makes termination unconditional.
 */
export async function ancestorChain(tdb: TenantDb, binderId: number): Promise<number[]> {
  const chain: number[] = [];
  const seen = new Set<number>();
  let cursor: number | null = binderId;
  for (let i = 0; cursor !== null && i <= MAX_BINDER_DEPTH + 1; i++) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    chain.push(cursor);
    const row: BinderRow | null = await getBinder(tdb, cursor);
    if (!row) break;
    cursor = row.parent_binder_id;
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Lock guards (migration 109)
//
// A locked binder freezes itself AND every section beneath it: nothing may be
// filed, unfiled, moved, reordered, re-bound, renamed, renumbered or deleted
// inside it until it is unlocked (Create Draft). Every mutating function in
// this module and in services/binderBinding.ts calls one of these first, so
// the rule cannot be bypassed by a route that forgets it.
// ---------------------------------------------------------------------------

/** The locked binder governing `binderId` (itself or an ancestor), or null. */
export async function lockingBinder(tdb: TenantDb, binderId: number): Promise<number | null> {
  const chain = await ancestorChain(tdb, binderId);
  if (chain.length === 0) return null;
  const row = await tdb.get<{ id: number }>(
    `SELECT id FROM document_binders
      WHERE id IN (${chain.map(() => "?").join(",")}) AND locked_at IS NOT NULL
      ORDER BY id LIMIT 1`,
    chain,
  );
  return row ? Number(row.id) : null;
}

/**
 * Refuse with 409 binder_locked when `binderId` or an ancestor is locked, and
 * with 409 binder_archived when it or an ancestor is archived (migration 113:
 * an archived binder is read-only until restored). Every mutating path already
 * calls this, so the archive rule cannot be bypassed either.
 */
export async function assertBinderUnlocked(tdb: TenantDb, binderId: number): Promise<void> {
  const locked = await lockingBinder(tdb, binderId);
  if (locked !== null) {
    throw new BinderValidationError(
      "binder_locked",
      "This binder is locked. Create a draft (unlock it) before changing its contents.",
      { locked_binder_id: locked },
    );
  }
  const archived = await archivedBinder(tdb, binderId);
  if (archived !== null) {
    throw new BinderValidationError(
      "binder_archived",
      "This binder is archived. Restore it before changing it.",
      { archived_binder_id: archived },
    );
  }
}

/** The archived binder governing `binderId` (itself or an ancestor), or null. */
export async function archivedBinder(tdb: TenantDb, binderId: number): Promise<number | null> {
  const chain = await ancestorChain(tdb, binderId);
  if (chain.length === 0) return null;
  const row = await tdb.get<{ id: number }>(
    `SELECT id FROM document_binders
      WHERE id IN (${chain.map(() => "?").join(",")}) AND lifecycle_status = ?
      ORDER BY id LIMIT 1`,
    [...chain, "archived"],
  );
  return row ? Number(row.id) : null;
}

/**
 * draft → active on first filing (migration 113). Every DRAFT binder in
 * `binderId`'s chain (a document filed in a section also files it in the
 * top-level binder) becomes active; each change is audited. The conditional
 * UPDATE makes a concurrent activation a no-op rather than a double audit.
 */
export async function activateDraftChain(tdb: TenantDb, binderId: number, actorId: number | null): Promise<number[]> {
  const chain = await ancestorChain(tdb, binderId);
  if (chain.length === 0) return [];
  const drafts = await tdb.all<{ id: number; tenant_id: number }>(
    `SELECT id, tenant_id FROM document_binders WHERE id IN (${chain.map(() => "?").join(",")}) AND lifecycle_status = ?`,
    [...chain, "draft"],
  );
  const activated: number[] = [];
  for (const d of drafts) {
    const r = await tdb.run(
      "UPDATE document_binders SET lifecycle_status = ? WHERE id = ? AND lifecycle_status = ?",
      ["active", d.id, "draft"],
    );
    if (r.changes === 0) continue;
    activated.push(Number(d.id));
    await writeAudit(tdb.raw, {
      actorId, actorType: actorId === null ? "system" : "user", tenantId: Number(d.tenant_id), module: "documents",
      action: "document.binder.lifecycle_change", targetType: "document_binders", targetId: Number(d.id),
      before: { lifecycle_status: "draft" },
      after: { lifecycle_status: "active", trigger: "first_document_filed" },
      source: "api",
    }).catch(() => undefined);
  }
  return activated;
}

/** Refuse when any binder in `binderId`'s subtree (including itself) is locked. */
export async function assertSubtreeUnlocked(tdb: TenantDb, binderId: number): Promise<void> {
  const scope = await binderSubtreeIds(tdb, binderId);
  const row = await tdb.get<{ id: number }>(
    `SELECT id FROM document_binders
      WHERE id IN (${scope.map(() => "?").join(",")}) AND locked_at IS NOT NULL
      ORDER BY id LIMIT 1`,
    scope,
  );
  if (row) {
    throw new BinderValidationError(
      "binder_locked",
      "A binder inside this one is locked. Unlock it first.",
      { locked_binder_id: Number(row.id) },
    );
  }
}

/**
 * `binderId` plus every descendant binder id, in no particular order.
 *
 * WITH RECURSIVE over parent_binder_id. Termination does not depend on the
 * tree being a tree: the recursive branch stops at MAX_BINDER_DEPTH + 1 levels,
 * so a hand-made cycle yields a bounded, duplicated walk that DISTINCT folds
 * back into a set. Both branches are rewritten by the tenantDb wrapper with
 * their own tenant predicate.
 */
export async function binderSubtreeIds(tdb: TenantDb, binderId: number, access?: BinderAccess): Promise<number[]> {
  // With `access`, the walk only descends into sections the caller may see, so
  // a hidden section — and everything beneath it — is left out. (The start
  // binder itself is checked by the caller: assertBinderVisible.)
  const pred = access ? binderAccessPredicate(access, "b") : { sql: "(1=1)", params: [] };
  const rows = await tdb.all<{ id: number }>(
    `WITH RECURSIVE subtree(id, depth) AS (
       SELECT id, 1 FROM document_binders WHERE id = ?
       UNION ALL
       SELECT b.id, s.depth + 1
         FROM document_binders b
         JOIN subtree s ON b.parent_binder_id = s.id
        WHERE s.depth <= ${MAX_BINDER_DEPTH} AND ${pred.sql}
     )
     SELECT DISTINCT id FROM subtree`,
    [binderId, ...pred.params],
  );
  return rows.map((r) => Number(r.id));
}

/**
 * The binder ids a "binder selection" means: the binder alone, or (the
 * default) the binder and all of its sections at any depth.
 */
export async function resolveBinderScope(
  tdb: TenantDb,
  binderId: number,
  includeDescendants = true,
  /**
   * With `access`: an empty array when the caller may not see the binder
   * (callers treat that as "matches nothing"), and hidden sections are left
   * out of the subtree.
   */
  access?: BinderAccess,
): Promise<number[]> {
  if (access && (await binderHiddenFrom(tdb, access, binderId))) return [];
  if (!includeDescendants) return [binderId];
  const ids = await binderSubtreeIds(tdb, binderId, access);
  return ids.length > 0 ? ids : [binderId];
}

/** Parse `include_descendants` from a query/body value; default true. */
export function parseIncludeDescendants(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "") return true;
  const s = String(raw).toLowerCase();
  return !(s === "false" || s === "0" || s === "no");
}

/** Depth of a binder placed under `parentId` (root = 1). */
async function depthUnder(tdb: TenantDb, parentId: number | null): Promise<number> {
  if (parentId === null) return 1;
  return (await ancestorChain(tdb, parentId)).length + 1;
}

/**
 * Validate a candidate parent for `binderId` (pass `null` for a new binder).
 *
 * Three ways this fails, and all three are real:
 *   - the parent does not exist (or belongs to another tenant, which the
 *     tenantDb predicate makes indistinguishable from "does not exist");
 *   - the move would create a cycle — the parent is the binder itself, or sits
 *     somewhere beneath it;
 *   - the result would exceed MAX_BINDER_DEPTH.
 */
async function assertPlaceable(
  tdb: TenantDb,
  binderId: number | null,
  parentId: number | null,
): Promise<void> {
  if (parentId === null) return;

  const parent = await getBinder(tdb, parentId);
  if (!parent) {
    throw new BinderValidationError("parent_not_found", "That parent binder does not exist.");
  }

  if (binderId !== null) {
    if (parentId === binderId) {
      throw new BinderValidationError(
        "binder_cycle",
        "A binder cannot be moved inside itself.",
      );
    }
    const chain = await ancestorChain(tdb, parentId);
    if (chain.includes(binderId)) {
      throw new BinderValidationError(
        "binder_cycle",
        "A binder cannot be moved inside one of its own sub-binders.",
      );
    }
  }

  if ((await depthUnder(tdb, parentId)) > MAX_BINDER_DEPTH) {
    throw new BinderValidationError(
      "binder_too_deep",
      `Binders may be nested at most ${MAX_BINDER_DEPTH} levels deep.`,
    );
  }
}

async function nextSiblingPosition(tdb: TenantDb, parentId: number | null): Promise<number> {
  const row = parentId === null
    ? await tdb.get<{ n: number | null }>(
        "SELECT MAX(position) AS n FROM document_binders WHERE parent_binder_id IS NULL",
      )
    : await tdb.get<{ n: number | null }>(
        "SELECT MAX(position) AS n FROM document_binders WHERE parent_binder_id = ?",
        [parentId],
      );
  return Number(row?.n ?? 0) + 1;
}

async function nextMemberPosition(tdb: TenantDb, binderId: number): Promise<number> {
  const row = await tdb.get<{ n: number | null }>(
    "SELECT MAX(position) AS n FROM document_binder_members WHERE binder_id = ?",
    [binderId],
  );
  return Number(row?.n ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// Binder CRUD
// ---------------------------------------------------------------------------

export interface BinderContextDefaults {
  brandId?: number | null;
  moleculeId?: number | null;
  therapyAreaId?: number | null;
  targetCountry?: string | null;
}

export async function createBinder(
  tdb: TenantDb,
  input: {
    name: string;
    parentBinderId: number | null;
    createdBy: number;
    sectionNumber?: string | null;
    defaults?: BinderContextDefaults;
    /**
     * Default 'tenant' for a top-level binder; a section inherits its parent
     * chain's scope (M10, see storableScope). 'division' requires a brand in
     * `defaults` — for a section under a division binder it defaults to the
     * inherited brand.
     */
    visibilityScope?: unknown;
  },
): Promise<BinderRow> {
  const name = normaliseBinderName(input.name);
  const requested = input.visibilityScope === undefined || input.visibilityScope === null || input.visibilityScope === ""
    ? null
    : normaliseVisibilityScope(input.visibilityScope);
  const sectionNumber = normaliseSectionNumber(input.sectionNumber ?? null);
  await assertPlaceable(tdb, null, input.parentBinderId);
  if (input.parentBinderId !== null) await assertBinderUnlocked(tdb, input.parentBinderId);

  const existing = await findSibling(tdb, input.parentBinderId, name);
  if (existing) {
    throw new BinderValidationError(
      "binder_name_taken",
      "A binder with that name already exists here.",
    );
  }
  const defaults = await validateContextDefaults(tdb, input.defaults ?? {});
  let visibilityScope: BinderVisibilityScope = requested ?? "tenant";
  if (input.parentBinderId !== null) {
    const restrictions = await restrictingRows(tdb, await ancestorChain(tdb, input.parentBinderId));
    // A section given its own brand keeps it; when that brand reaches people
    // the parent's does not, the default falls back to private (narrower).
    const inherited = (await storableScope(tdb, restrictions, input.createdBy, defaults.brand_id))
      ?? { scope: "private" as const, brandId: defaults.brand_id };
    if (requested === null) {
      visibilityScope = inherited.scope;
      if (inherited.scope === "division") defaults.brand_id = inherited.brandId;
    } else {
      if (requested === "division" && defaults.brand_id === null && inherited.scope === "division") defaults.brand_id = inherited.brandId;
      await assertSectionScopeWithin(tdb, restrictions, requested, defaults.brand_id);
    }
  }
  if (visibilityScope === "division" && defaults.brand_id === null) {
    throw new BinderValidationError("brand_required", "Choose a brand: a division-only binder is shared with the divisions that brand belongs to.");
  }
  const position = await nextSiblingPosition(tdb, input.parentBinderId);

  const res = await tdb.run(
    `INSERT INTO document_binders
       (name, parent_binder_id, created_by, section_number, position,
        brand_id, molecule_id, therapy_area_id, target_country, visibility_scope, lifecycle_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      name, input.parentBinderId, input.createdBy, sectionNumber, position,
      defaults.brand_id, defaults.molecule_id, defaults.therapy_area_id, defaults.target_country, visibilityScope,
      // Migration 113: a new top-level binder starts as a draft (creator and
      // tenant admins only) until its first document is filed. A section
      // follows the binder it sits in, so it is created active.
      input.parentBinderId === null ? "draft" : "active",
    ],
  );
  const row = await getBinder(tdb, Number(res.lastInsertRowid));
  if (!row) throw new Error("binder could not be read back");
  return row;
}

/**
 * Sibling lookup for the duplicate-name rule. Case-insensitive, matching the
 * unique indexes of migration 116: "Q3 Filing" and "q3 filing" are one name.
 *
 * Split in two because `parent_binder_id = NULL` never matches in SQL — the
 * root case genuinely needs `IS NULL`, and binding NULL into a `?` fails in
 * this Postgres setup with "could not determine data type of parameter".
 */
async function findSibling(
  tdb: TenantDb,
  parentId: number | null,
  name: string,
): Promise<BinderRow | null> {
  const sql =
    parentId === null
      ? `SELECT ${BINDER_COLUMNS} FROM document_binders WHERE parent_binder_id IS NULL AND lower(name) = lower(?)`
      : `SELECT ${BINDER_COLUMNS} FROM document_binders WHERE parent_binder_id = ? AND lower(name) = lower(?)`;
  const params = parentId === null ? [name] : [parentId, name];
  return (await tdb.get<BinderRow>(sql, params)) ?? null;
}

export async function renameBinder(
  tdb: TenantDb,
  binderId: number,
  rawName: string,
): Promise<BinderRow> {
  const name = normaliseBinderName(rawName);
  const binder = await requireBinder(tdb, binderId);
  await assertBinderUnlocked(tdb, binderId);
  const clash = await findSibling(tdb, binder.parent_binder_id, name);
  if (clash && clash.id !== binderId) {
    throw new BinderValidationError(
      "binder_name_taken",
      "A binder with that name already exists here.",
    );
  }
  await tdb.run("UPDATE document_binders SET name = ? WHERE id = ?", [name, binderId]);
  return { ...binder, name };
}

/** Re-parent a binder. `newParentId === null` moves it to the root. */
export async function moveBinder(
  tdb: TenantDb,
  binderId: number,
  newParentId: number | null,
): Promise<BinderRow> {
  const binder = await requireBinder(tdb, binderId);
  await assertPlaceable(tdb, binderId, newParentId);
  // Moving changes both the source and the destination: neither side, nor
  // anything inside the moved subtree, may be locked.
  if (binder.parent_binder_id !== null) await assertBinderUnlocked(tdb, binder.parent_binder_id);
  await assertSubtreeUnlocked(tdb, binderId);
  if (newParentId !== null) await assertBinderUnlocked(tdb, newParentId);

  const clash = await findSibling(tdb, newParentId, binder.name);
  if (clash && clash.id !== binderId) {
    throw new BinderValidationError(
      "binder_name_taken",
      "A binder with that name already exists in the destination.",
    );
  }

  // The subtree moves with the binder, so its deepest leaf must still fit.
  const deepest = await subtreeDepth(tdb, binderId);
  if ((await depthUnder(tdb, newParentId)) + deepest - 1 > MAX_BINDER_DEPTH) {
    throw new BinderValidationError(
      "binder_too_deep",
      `Binders may be nested at most ${MAX_BINDER_DEPTH} levels deep.`,
    );
  }

  if (newParentId === binder.parent_binder_id) return binder;
  // M10: carry the scope (and any draft restriction) it effectively has
  // today onto the row, so leaving its ancestors never widens who sees it.
  // Under the new parent the runtime chain rule narrows it further, never the reverse.
  await materialiseEffectiveVisibility(tdb, binder, newParentId);
  // A moved binder lands at the END of its new siblings.
  const position = await nextSiblingPosition(tdb, newParentId);
  await tdb.run("UPDATE document_binders SET parent_binder_id = ?, position = ? WHERE id = ?", [
    newParentId,
    position,
    binderId,
  ]);
  return (await getBinder(tdb, binderId))!;
}

/** Levels in the subtree rooted at `binderId` (the binder alone = 1). */
async function subtreeDepth(tdb: TenantDb, binderId: number): Promise<number> {
  let frontier = [binderId];
  let depth = 1;
  for (let level = 0; level < MAX_BINDER_DEPTH && frontier.length > 0; level++) {
    const rows = await tdb.all<{ id: number }>(
      `SELECT id FROM document_binders WHERE parent_binder_id IN (${frontier.map(() => "?").join(",")})`,
      frontier,
    );
    frontier = rows.map((r) => r.id);
    if (frontier.length > 0) depth++;
  }
  return depth;
}

async function validateContextDefaults(
  tdb: TenantDb,
  d: BinderContextDefaults,
): Promise<{ brand_id: number | null; molecule_id: number | null; therapy_area_id: number | null; target_country: string | null }> {
  const brandId = optionalId(d.brandId, "invalid_brand");
  const moleculeId = optionalId(d.moleculeId, "invalid_molecule");
  const therapyAreaId = optionalId(d.therapyAreaId, "invalid_therapy_area");
  const country = normaliseCountryCode(d.targetCountry);
  if (brandId !== null && !(await tdb.get("SELECT id FROM brands WHERE id = ?", [brandId]))) {
    throw new BinderValidationError("invalid_brand", "That brand does not exist.");
  }
  if (moleculeId !== null && !(await tdb.get("SELECT id FROM molecules WHERE id = ?", [moleculeId]))) {
    throw new BinderValidationError("invalid_molecule", "That molecule does not exist.");
  }
  if (therapyAreaId !== null && !(await tdb.get("SELECT id FROM therapy_areas WHERE id = ?", [therapyAreaId]))) {
    throw new BinderValidationError("invalid_therapy_area", "That therapy area does not exist.");
  }
  return { brand_id: brandId, molecule_id: moleculeId, therapy_area_id: therapyAreaId, target_country: country };
}

export interface BinderSettingsPatch {
  sectionNumber?: unknown;
  showSectionNumbers?: unknown;
  brandId?: unknown;
  moleculeId?: unknown;
  therapyAreaId?: unknown;
  targetCountry?: unknown;
  /** Must be a member of the binder's subtree that the caller may read (checked by the caller). */
  thumbnailDocumentId?: unknown;
}

/**
 * Update section number, the numbering switch, context defaults and the
 * thumbnail. Only the keys present in `patch` change. Returns before/after for
 * the audit row.
 */
export async function updateBinderSettings(
  tdb: TenantDb,
  binderId: number,
  patch: BinderSettingsPatch,
  opts: { canReadDocument?: (documentId: number) => Promise<boolean> } = {},
): Promise<{ before: BinderRow; after: BinderRow }> {
  const before = await requireBinder(tdb, binderId);
  await assertBinderUnlocked(tdb, binderId);
  const sets: string[] = [];
  const params: unknown[] = [];
  if ("sectionNumber" in patch) {
    sets.push("section_number = ?");
    params.push(normaliseSectionNumber(patch.sectionNumber));
  }
  if ("showSectionNumbers" in patch) {
    if (typeof patch.showSectionNumbers !== "boolean") {
      throw new BinderValidationError("invalid_show_section_numbers", "show_section_numbers must be true or false.");
    }
    sets.push("show_section_numbers = ?");
    params.push(patch.showSectionNumbers);
  }
  const ctx: BinderContextDefaults = {};
  if ("brandId" in patch) ctx.brandId = patch.brandId as number | null;
  if ("moleculeId" in patch) ctx.moleculeId = patch.moleculeId as number | null;
  if ("therapyAreaId" in patch) ctx.therapyAreaId = patch.therapyAreaId as number | null;
  if ("targetCountry" in patch) ctx.targetCountry = patch.targetCountry as string | null;
  const validated = await validateContextDefaults(tdb, ctx);
  if ("brandId" in patch && validated.brand_id === null && before.visibility_scope === "division") {
    throw new BinderValidationError("brand_required", "A division-only binder needs a brand. Change who can see it first.");
  }
  if ("brandId" in patch) { sets.push("brand_id = ?"); params.push(validated.brand_id); }
  if ("moleculeId" in patch) { sets.push("molecule_id = ?"); params.push(validated.molecule_id); }
  if ("therapyAreaId" in patch) { sets.push("therapy_area_id = ?"); params.push(validated.therapy_area_id); }
  if ("targetCountry" in patch) { sets.push("target_country = ?"); params.push(validated.target_country); }
  if ("thumbnailDocumentId" in patch) {
    const docId = optionalId(patch.thumbnailDocumentId, "invalid_thumbnail");
    if (docId !== null) {
      const scope = await binderSubtreeIds(tdb, binderId);
      const member = await tdb.get<{ id: number }>(
        `SELECT id FROM document_binder_members WHERE document_id = ? AND binder_id IN (${scope.map(() => "?").join(",")})`,
        [docId, ...scope],
      );
      if (!member) {
        throw new BinderValidationError("thumbnail_not_member", "The thumbnail must be a document filed in this binder.");
      }
      if (opts.canReadDocument && !(await opts.canReadDocument(docId))) {
        throw new BinderValidationError("document_not_readable", "You do not have access to that document.");
      }
    }
    sets.push("thumbnail_document_id = ?");
    params.push(docId);
  }
  if (sets.length === 0) return { before, after: before };
  await tdb.run(`UPDATE document_binders SET ${sets.join(", ")} WHERE id = ?`, [...params, binderId]);
  return { before, after: (await getBinder(tdb, binderId))! };
}

/**
 * Delete a binder — but only an EMPTY one.
 *
 * Chosen over cascade-deleting the subtree, and the choice is enforced by the
 * COUNT queries below rather than described by this comment:
 *   - This is an MLR library. One click that silently unfiles several hundred
 *     approved documents, with no undo and no per-document audit entry, is a
 *     bad trade for saving the user three clicks.
 *   - The FK on parent_binder_id still carries ON DELETE CASCADE, but only so
 *     that deleting a TENANT can complete. It is never reached through this
 *     function, because this function refuses before it issues the DELETE.
 *
 * Emptiness is judged on the RAW member count, not the caller-visible one. A
 * binder holding one document the caller cannot read is still not empty.
 */
export async function deleteBinder(tdb: TenantDb, binderId: number): Promise<void> {
  await requireBinder(tdb, binderId);
  await assertBinderUnlocked(tdb, binderId);
  // A binder with recorded (locked) versions keeps them forever — and so it
  // cannot be deleted: the snapshots would lose the binder they describe.
  const versions = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM binder_versions WHERE binder_id = ?",
    [binderId],
  );
  if (Number(versions?.n ?? 0) > 0) {
    throw new BinderValidationError(
      "binder_has_versions",
      "This binder has locked versions on record and cannot be deleted.",
    );
  }

  const kids = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_binders WHERE parent_binder_id = ?",
    [binderId],
  );
  if (Number(kids?.n ?? 0) > 0) {
    throw new BinderValidationError(
      "binder_not_empty",
      "This binder still contains sub-binders. Move or delete them first.",
    );
  }

  const members = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_binder_members WHERE binder_id = ?",
    [binderId],
  );
  if (Number(members?.n ?? 0) > 0) {
    throw new BinderValidationError(
      "binder_not_empty",
      "This binder still contains documents. Remove them first.",
    );
  }

  // A compliance package binder keeps its package (and its generated,
  // immutable Form 2253 data sheets) — so it is never deleted.
  const pkg = await tdb.get<{ id: number }>("SELECT id FROM compliance_packages WHERE binder_id = ?", [binderId]);
  if (pkg) {
    throw new BinderValidationError("binder_has_versions", "This binder is a compliance package and cannot be deleted.");
  }
  const planned = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM binder_planned_documents WHERE binder_id = ? AND resulting_document_id IS NULL",
    [binderId],
  );
  if (Number(planned?.n ?? 0) > 0) {
    throw new BinderValidationError(
      "binder_not_empty",
      "This binder still has planned document slots. Remove them first.",
    );
  }

  await tdb.run("DELETE FROM document_binders WHERE id = ?", [binderId]);
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

function parseIdList(raw: unknown, code: string): number[] {
  if (!Array.isArray(raw)) throw new BinderValidationError(code, "An ordered list of ids is required.");
  const ids = raw.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new BinderValidationError(code, "Every id must be a positive integer.");
  }
  if (new Set(ids).size !== ids.length) {
    throw new BinderValidationError(code, "The list contains a duplicate id.");
  }
  return ids;
}

/**
 * Reorder the children of `parentId` (null = root binders).
 *
 * `orderedIds` must be EXACTLY the current set of siblings — a permutation.
 * The tree itself is not visibility-filtered (every user sees the same binder
 * names), so there is no hidden sibling that could make a full list
 * impossible, and a partial list would be ambiguous.
 */
export async function reorderBinders(
  tdb: TenantDb,
  parentId: number | null,
  rawIds: unknown,
  /**
   * With `access`, the list must be exactly the siblings the CALLER can see;
   * when some are hidden from them, the listed binders are permuted among the
   * position slots they already hold and hidden siblings keep theirs (the
   * same approach reorderMembers takes for unreadable documents).
   */
  access?: BinderAccess,
): Promise<number[]> {
  const orderedIds = parseIdList(rawIds, "invalid_order");
  if (parentId !== null) {
    await requireBinder(tdb, parentId);
    await assertBinderUnlocked(tdb, parentId);
  }
  const pred = access ? binderAccessPredicate(access, "b") : { sql: "(1=1)", params: [] };
  const siblings = parentId === null
    ? await tdb.all<{ id: number; position: number; visible: boolean }>(
        `SELECT b.id, b.position, ${pred.sql} AS visible FROM document_binders b WHERE b.parent_binder_id IS NULL ORDER BY b.position ASC, b.name ASC, b.id ASC`,
        pred.params,
      )
    : await tdb.all<{ id: number; position: number; visible: boolean }>(
        `SELECT b.id, b.position, ${pred.sql} AS visible FROM document_binders b WHERE b.parent_binder_id = ? ORDER BY b.position ASC, b.name ASC, b.id ASC`,
        [...pred.params, parentId],
      );
  const visible = siblings.filter((s) => s.visible === true || String(s.visible) === "true" || Number(s.visible) === 1);
  const current = new Set(visible.map((s) => Number(s.id)));
  if (current.size !== orderedIds.length || orderedIds.some((id) => !current.has(id))) {
    throw new BinderValidationError(
      "invalid_order",
      "The order must list every sub-binder of this parent exactly once.",
    );
  }
  if (visible.length === siblings.length) {
    for (let i = 0; i < orderedIds.length; i++) {
      await tdb.run("UPDATE document_binders SET position = ? WHERE id = ?", [i + 1, orderedIds[i]]);
    }
    return orderedIds;
  }
  const slots = visible.map((s) => Number(s.position));
  for (let i = 1; i < slots.length; i++) if (slots[i]! <= slots[i - 1]!) slots[i] = slots[i - 1]! + 1;
  for (let i = 0; i < orderedIds.length; i++) {
    await tdb.run("UPDATE document_binders SET position = ? WHERE id = ?", [slots[i], orderedIds[i]]);
  }
  return orderedIds;
}

/**
 * Reorder the member documents of one binder.
 *
 * Unlike the binder tree, a binder's members ARE visibility-filtered, so the
 * caller may legitimately not know every member. The listed documents are
 * therefore permuted among the position slots THEY currently occupy; members
 * the caller did not list (including ones they cannot see) keep their slots.
 * Every listed id must be a member of this binder.
 */
export async function reorderMembers(
  tdb: TenantDb,
  binderId: number,
  rawDocumentIds: unknown,
): Promise<number[]> {
  const orderedIds = parseIdList(rawDocumentIds, "invalid_order");
  await requireBinder(tdb, binderId);
  await assertBinderUnlocked(tdb, binderId);
  if (orderedIds.length === 0) return [];
  const rows = await tdb.all<{ id: number; document_id: number; position: number }>(
    `SELECT id, document_id, position FROM document_binder_members
      WHERE binder_id = ? AND document_id IN (${orderedIds.map(() => "?").join(",")})
      ORDER BY position ASC, id ASC`,
    [binderId, ...orderedIds],
  );
  if (rows.length !== orderedIds.length) {
    throw new BinderValidationError("invalid_order", "Every listed document must be filed in this binder.");
  }
  // Slots currently held by the listed members, in ascending order. If two
  // members share a slot (rows filed before positions existed), spread them.
  const slots = rows.map((r) => Number(r.position));
  for (let i = 1; i < slots.length; i++) if (slots[i]! <= slots[i - 1]!) slots[i] = slots[i - 1]! + 1;
  const memberByDoc = new Map(rows.map((r) => [Number(r.document_id), Number(r.id)]));
  for (let i = 0; i < orderedIds.length; i++) {
    await tdb.run("UPDATE document_binder_members SET position = ? WHERE id = ?", [
      slots[i],
      memberByDoc.get(orderedIds[i]!),
    ]);
  }
  return orderedIds;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Every binder in the tenant, flat, ordered so a caller can build the tree
 * without a second query. The tree is shared across the tenant (see the module
 * header), so there is no visibility filtering here — only on CONTENTS.
 */
export async function listAllBinders(tdb: TenantDb): Promise<BinderRow[]> {
  return tdb.all<BinderRow>(
    `SELECT ${BINDER_COLUMNS}
       FROM document_binders
      ORDER BY ${BINDER_ORDER}`,
  );
}

function assertPredicate(visibility: VisibilityContext): void {
  if (!visibility.usePredicate) {
    throw new BinderValidationError(
      "visibility_predicate_unavailable",
      "Binder listing is unavailable for this user type.",
    );
  }
}

/**
 * Direct and recursive caller-visible document counts for EVERY binder in one
 * query. The recursive CTE builds (ancestor, binder) closure pairs bounded by
 * the depth cap; COUNT(DISTINCT) makes a document filed in two sections of the
 * same binder count once. Only documents passing buildVisibilityPredicate are
 * counted.
 */
export async function binderDocumentCounts(
  tdb: TenantDb,
  visibility: VisibilityContext,
  /** With `access`, documents in sections hidden from the caller are not counted towards their parents. */
  access?: BinderAccess,
): Promise<Map<number, { direct: number; recursive: number }>> {
  assertPredicate(visibility);
  const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
  const a0 = access ? binderAccessPredicate(access, "b0") : { sql: "(1=1)", params: [] };
  const a1 = access ? binderAccessPredicate(access, "b") : { sql: "(1=1)", params: [] };
  const recursive = await tdb.all<{ id: number; n: number | string }>(
    `WITH RECURSIVE closure(ancestor_id, binder_id, depth) AS (
       SELECT b0.id, b0.id, 1 FROM document_binders b0 WHERE ${a0.sql}
       UNION ALL
       SELECT c.ancestor_id, b.id, c.depth + 1
         FROM document_binders b
         JOIN closure c ON b.parent_binder_id = c.binder_id
        WHERE c.depth <= ${MAX_BINDER_DEPTH} AND ${a1.sql}
     )
     SELECT c.ancestor_id AS id, COUNT(DISTINCT d.id) AS n
       FROM closure c
       JOIN document_binder_members m ON m.binder_id = c.binder_id
       JOIN documents d ON d.id = m.document_id
      WHERE ${pred}
      GROUP BY c.ancestor_id`,
    [...a0.params, ...a1.params, ...params],
  );
  const direct = await tdb.all<{ id: number; n: number | string }>(
    `SELECT m.binder_id AS id, COUNT(DISTINCT d.id) AS n
       FROM document_binder_members m
       JOIN documents d ON d.id = m.document_id
      WHERE ${pred}
      GROUP BY m.binder_id`,
    params,
  );
  const out = new Map<number, { direct: number; recursive: number }>();
  for (const r of recursive) out.set(Number(r.id), { direct: 0, recursive: Number(r.n) });
  for (const r of direct) {
    const cur = out.get(Number(r.id)) ?? { direct: 0, recursive: 0 };
    cur.direct = Number(r.n);
    out.set(Number(r.id), cur);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Binder list page (/app/binders)
// ---------------------------------------------------------------------------

export const BINDER_LIST_PAGE_SIZE = 20;
export const BINDER_LIST_SORTS = ["name_asc", "name_desc", "last_modified", "created"] as const;
export type BinderListSort = (typeof BINDER_LIST_SORTS)[number];

export interface BinderListOptions {
  /** Matches the binder's own name OR any descendant section's name. */
  q?: string;
  status?: "all" | "locked" | "unlocked";
  brandId?: number | null;
  createdBy?: number | null;
  hasDocuments?: "all" | "with" | "empty";
  sort?: BinderListSort;
  page?: number;
  pageSize?: number;
  /** The caller's binder access — hidden sections do not count towards a binder's documents. */
  access?: BinderAccess;
}

export interface BinderListItem extends BinderRow {
  brand_name: string | null;
  created_by_name: string | null;
  /** DIRECT sub-binders (sections) only. */
  section_count: number;
  /**
   * Distinct caller-visible documents in the binder and every section beneath
   * it; null when the caller's visibility rule has no predicate form (external
   * designers), in which case no count is better than a wrong one.
   */
  document_count: number | null;
  /**
   * Derived, there is no updated_at column: the newest of the binder's and its
   * sections' created_at, the caller-visible member added_at anywhere in the
   * subtree, the lock time and the last auto-filing run.
   */
  last_modified_at: string;
  /** Only when the caller may read the thumbnail document. */
  thumbnail: { document_id: number; asset_id: number | null; mime_type: string | null } | null;
}

function maxIso(values: Array<string | Date | null | undefined>): string {
  let best = 0;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const t = new Date(v).getTime();
    if (Number.isFinite(t) && t > best) best = t;
  }
  return new Date(best).toISOString();
}

/** ILIKE pattern for a user-typed substring: % and _ are literal. */
export function likePattern(raw: string): string {
  return `%${raw.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The binder list page: TOP-LEVEL binders (sections are reached through their
 * binder), searched, filtered, sorted and paged.
 *
 * `rows` is the flat binder list the caller is allowed to see (all binders of
 * the tenant, or a narrower visibility-filtered set); a section whose parent
 * is not in `rows` is ignored. Every count is caller-visible: the recursive
 * document count comes from binderDocumentCounts (the same closure query the
 * tree panel uses) and the member timestamps are read through
 * buildVisibilityPredicate, so neither a count nor a "last modified" moment can
 * reveal a document the caller could not open.
 */
export async function listBinderLibrary(
  tdb: TenantDb,
  visibility: VisibilityContext,
  rows: BinderRow[],
  opts: BinderListOptions = {},
): Promise<{ binders: BinderListItem[]; total: number; page: number; page_size: number; creators: Array<{ id: number; name: string }> }> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const children = new Map<number, BinderRow[]>();
  for (const r of rows) {
    if (r.parent_binder_id === null || !byId.has(r.parent_binder_id)) continue;
    children.set(r.parent_binder_id, [...(children.get(r.parent_binder_id) ?? []), r]);
  }
  // Root of every row, walked through the visible rows only (bounded).
  const rootOf = new Map<number, number | null>();
  for (const r of rows) {
    let cur: BinderRow | undefined = r;
    for (let i = 0; cur && cur.parent_binder_id !== null && i <= MAX_BINDER_DEPTH + 1; i++) cur = byId.get(cur.parent_binder_id);
    rootOf.set(r.id, cur && cur.parent_binder_id === null ? cur.id : null);
  }
  const subtreeOf = (rootId: number): BinderRow[] => rows.filter((r) => rootOf.get(r.id) === rootId);

  let roots = rows.filter((r) => r.parent_binder_id === null);

  // Search: the binder's own name, or any of its sections' names (ILIKE).
  const q = (opts.q ?? "").trim().slice(0, 200);
  if (q) {
    const hits = await tdb.all<{ id: number }>(
      "SELECT id FROM document_binders WHERE name ILIKE ?",
      [likePattern(q)],
    );
    const matchedRoots = new Set<number>();
    for (const h of hits) {
      const root = rootOf.get(Number(h.id));
      if (root !== undefined && root !== null) matchedRoots.add(root);
    }
    roots = roots.filter((r) => matchedRoots.has(r.id));
  }
  if (opts.status === "locked") roots = roots.filter((r) => r.locked_at !== null);
  if (opts.status === "unlocked") roots = roots.filter((r) => r.locked_at === null);
  if (opts.brandId) roots = roots.filter((r) => r.brand_id === opts.brandId);
  if (opts.createdBy) roots = roots.filter((r) => r.created_by === opts.createdBy);

  const counts = visibility.usePredicate ? await binderDocumentCounts(tdb, visibility, opts.access) : null;
  const docCount = (id: number): number | null => (counts ? counts.get(id)?.recursive ?? 0 : null);
  if (opts.hasDocuments === "with") roots = roots.filter((r) => (docCount(r.id) ?? 0) > 0);
  if (opts.hasDocuments === "empty") roots = roots.filter((r) => (docCount(r.id) ?? 0) === 0);

  // Newest caller-visible member filing per binder.
  const lastAdded = new Map<number, string>();
  if (visibility.usePredicate) {
    const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
    for (const r of await tdb.all<{ binder_id: number; last_added_at: string }>(
      `SELECT m.binder_id, MAX(m.added_at) AS last_added_at
         FROM document_binder_members m
         JOIN documents d ON d.id = m.document_id
        WHERE ${pred}
        GROUP BY m.binder_id`,
      params,
    )) lastAdded.set(Number(r.binder_id), r.last_added_at);
  }
  const lastModified = new Map<number, string>();
  for (const root of roots) {
    const sub = subtreeOf(root.id);
    lastModified.set(root.id, maxIso([
      ...sub.map((b) => b.created_at),
      ...sub.map((b) => lastAdded.get(b.id)),
      root.locked_at,
      root.last_auto_filed_at,
    ]));
  }

  const sort = opts.sort && (BINDER_LIST_SORTS as readonly string[]).includes(opts.sort) ? opts.sort : "name_asc";
  const byName = (a: BinderRow, b: BinderRow) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id - b.id;
  roots.sort((a, b) => {
    if (sort === "name_desc") return byName(b, a);
    if (sort === "last_modified") return lastModified.get(b.id)!.localeCompare(lastModified.get(a.id)!) || byName(a, b);
    if (sort === "created") return new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || b.id - a.id;
    return byName(a, b);
  });

  const pageSize = Math.min(Math.max(Math.floor(opts.pageSize ?? BINDER_LIST_PAGE_SIZE) || BINDER_LIST_PAGE_SIZE, 1), 100);
  const total = roots.length;
  const page = Math.max(1, Math.floor(opts.page ?? 1) || 1);
  const slice = roots.slice((page - 1) * pageSize, page * pageSize);

  // Names for the page, plus the created-by facet across every listed root.
  const userIds = Array.from(new Set(rows.filter((r) => r.parent_binder_id === null).map((r) => r.created_by)));
  const users = userIds.length === 0 ? [] : await tdb.all<{ id: number; name: string }>(
    `SELECT id, COALESCE(NULLIF(TRIM(display_name), ''), name) AS name FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`,
    userIds,
  );
  const userName = new Map(users.map((u) => [Number(u.id), u.name]));
  const brandIds = Array.from(new Set(slice.map((r) => r.brand_id).filter((x): x is number => x !== null)));
  const brands = brandIds.length === 0 ? [] : await tdb.all<{ id: number; name: string }>(
    `SELECT id, name FROM brands WHERE id IN (${brandIds.map(() => "?").join(",")})`,
    brandIds,
  );
  const brandName = new Map(brands.map((b) => [Number(b.id), b.name]));

  // Thumbnails only for documents the caller can read.
  const thumbIds = Array.from(new Set(slice.map((r) => r.thumbnail_document_id).filter((x): x is number => x !== null)));
  let readableThumbs = new Set<number>();
  if (thumbIds.length > 0 && visibility.usePredicate) {
    const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
    readableThumbs = new Set((await tdb.all<{ id: number }>(
      `SELECT d.id FROM documents d WHERE d.id IN (${thumbIds.map(() => "?").join(",")}) AND ${pred}`,
      [...thumbIds, ...params],
    )).map((r) => Number(r.id)));
  }
  const previews = await previewAssetsFor(tdb, Array.from(readableThumbs));

  const binders: BinderListItem[] = slice.map((r) => {
    const thumbDoc = r.thumbnail_document_id !== null && readableThumbs.has(r.thumbnail_document_id) ? r.thumbnail_document_id : null;
    const p = thumbDoc === null ? undefined : previews.get(thumbDoc);
    return {
      ...r,
      brand_name: r.brand_id === null ? null : brandName.get(r.brand_id) ?? null,
      created_by_name: userName.get(r.created_by) ?? null,
      section_count: (children.get(r.id) ?? []).length,
      document_count: docCount(r.id),
      last_modified_at: lastModified.get(r.id)!,
      thumbnail: thumbDoc === null ? null : { document_id: thumbDoc, asset_id: p?.thumbId ?? null, mime_type: p?.thumbMime ?? null },
    };
  });
  const creators = userIds
    .map((id) => ({ id, name: userName.get(id) ?? `User ${id}` }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { binders, total, page, page_size: pageSize, creators };
}

/**
 * Global search: up to `limit` binders (top-level or section) whose name
 * matches, from `rows` (the caller-visible binder list), each with its
 * caller-visible recursive document count.
 */
export async function searchBinders(
  tdb: TenantDb,
  visibility: VisibilityContext,
  rows: BinderRow[],
  q: string,
  limit = 5,
  access?: BinderAccess,
): Promise<Array<{ id: number; name: string; parent_binder_id: number | null; document_count: number | null }>> {
  const term = q.trim().slice(0, 200);
  if (term.length < 2 || rows.length === 0) return [];
  const allowed = new Set(rows.map((r) => r.id));
  const hits = (await tdb.all<{ id: number; name: string; parent_binder_id: number | null }>(
    `SELECT id, name, parent_binder_id FROM document_binders
      WHERE name ILIKE ?
      ORDER BY (parent_binder_id IS NULL) DESC, name ASC, id ASC
      LIMIT 200`,
    [likePattern(term)],
  )).filter((h) => allowed.has(Number(h.id))).slice(0, limit);
  if (hits.length === 0) return [];
  const counts = visibility.usePredicate ? await binderDocumentCounts(tdb, visibility, access) : null;
  return hits.map((h) => ({
    id: Number(h.id),
    name: h.name,
    parent_binder_id: h.parent_binder_id === null ? null : Number(h.parent_binder_id),
    document_count: counts ? counts.get(Number(h.id))?.recursive ?? 0 : null,
  }));
}

/**
 * The immediate children of a binder — sub-binders and member documents — for
 * tree navigation. `binderId === null` lists the root.
 *
 * External designers are the documented exception to the predicate path
 * (`usePredicate === false`, see documentVisibility.ts). For them the caller
 * must fall back to per-document canRead — this refuses rather than quietly
 * applying a predicate that does not encode their rule.
 */
export async function listBinderContents(
  tdb: TenantDb,
  binderId: number | null,
  visibility: VisibilityContext,
  /** With `access`, sub-binders hidden from the caller are left out. */
  access?: BinderAccess,
  /** Top level only: archived binders are left out unless asked for (migration 113). */
  opts: { includeArchived?: boolean } = {},
): Promise<{ binders: BinderWithCounts[]; documents: DocumentRow[] }> {
  assertPredicate(visibility);

  const a = access ? binderAccessPredicate(access, "b") : { sql: "(1=1)", params: [] };
  const archived = opts.includeArchived ? "" : " AND b.lifecycle_status <> ?";
  const childBinders =
    binderId === null
      ? await tdb.all<BinderRow>(
          `SELECT ${binderColumns("b")}
             FROM document_binders b WHERE b.parent_binder_id IS NULL AND ${a.sql}${archived} ORDER BY b.position ASC, b.name ASC, b.id ASC`,
          opts.includeArchived ? a.params : [...a.params, "archived"],
        )
      : await tdb.all<BinderRow>(
          `SELECT ${binderColumns("b")}
             FROM document_binders b WHERE b.parent_binder_id = ? AND ${a.sql} ORDER BY b.position ASC, b.name ASC, b.id ASC`,
          [binderId, ...a.params],
        );

  const documents =
    binderId === null ? [] : await listBinderDocuments(tdb, binderId, visibility, { includeDescendants: false });

  const binders: BinderWithCounts[] = [];
  for (const b of childBinders) {
    binders.push({
      ...b,
      child_binder_count: Number(
        (
          await tdb.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM document_binders b WHERE b.parent_binder_id = ? AND ${a.sql}`,
            [b.id, ...a.params],
          )
        )?.n ?? 0,
      ),
      document_count: await countVisibleMembers(tdb, [b.id], visibility),
      document_count_recursive: await countVisibleMembers(tdb, await binderSubtreeIds(tdb, b.id, access), visibility),
    });
  }

  return { binders, documents };
}

/**
 * The member documents of a binder that the caller may read.
 *
 * Direct members come back in binder position order. With
 * `includeDescendants` the binder's whole subtree is included, each document
 * once (DISTINCT), ordered by document number.
 */
export async function listBinderDocuments(
  tdb: TenantDb,
  binderId: number,
  visibility: VisibilityContext,
  opts: { includeDescendants?: boolean; page?: number; perPage?: number; access?: BinderAccess } = {},
): Promise<DocumentRow[]> {
  assertPredicate(visibility);
  const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
  const paging = pagingClause(opts.page, opts.perPage);
  if (!opts.includeDescendants) {
    return tdb.all<DocumentRow>(
      `SELECT d.* FROM documents d
         JOIN document_binder_members m ON m.document_id = d.id
        WHERE m.binder_id = ? AND ${pred}
        ORDER BY m.position ASC, m.id ASC
        ${paging}`,
      [binderId, ...params],
    );
  }
  const scope = await binderSubtreeIds(tdb, binderId, opts.access);
  return tdb.all<DocumentRow>(
    `SELECT d.* FROM documents d
      WHERE ${pred}
        AND EXISTS (SELECT 1 FROM document_binder_members m
                     WHERE m.document_id = d.id AND m.binder_id IN (${scope.map(() => "?").join(",")}))
      ORDER BY d.document_number ASC, d.id ASC
      ${paging}`,
    [...params, ...scope],
  );
}

function pagingClause(page?: number, perPage?: number): string {
  if (!page && !perPage) return "";
  const size = Math.min(Math.max(Math.floor(perPage ?? BINDER_SECTION_PAGE_SIZE) || BINDER_SECTION_PAGE_SIZE, 1), 200);
  const p = Math.max(1, Math.floor(page ?? 1) || 1);
  // Inlined as validated integers: the tenantDb parser rejects a parameterised LIMIT.
  return `LIMIT ${size} OFFSET ${(p - 1) * size}`;
}

/** Distinct caller-visible documents filed in any of `binderIds`. */
export async function countVisibleMembers(
  tdb: TenantDb,
  binderIds: number[],
  visibility: VisibilityContext,
): Promise<number> {
  if (binderIds.length === 0) return 0;
  const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(DISTINCT d.id) AS n FROM documents d
       JOIN document_binder_members m ON m.document_id = d.id
      WHERE m.binder_id IN (${binderIds.map(() => "?").join(",")}) AND ${pred}`,
    [...binderIds, ...params],
  );
  return Number(row?.n ?? 0);
}

/**
 * Which binders a given document is filed in.
 *
 * The caller must have established that it may read the document — this is
 * called from the document detail surface, which has already authorised.
 */
export async function listBindersForDocument(
  tdb: TenantDb,
  documentId: number,
  /** With `access`, binders hidden from the caller are left out. */
  access?: BinderAccess,
): Promise<BinderRow[]> {
  const rows = await tdb.all<BinderRow>(
    `SELECT ${binderColumns("b")}
       FROM document_binders b
       JOIN document_binder_members m ON m.binder_id = b.id
      WHERE m.document_id = ?
      ORDER BY b.name`,
    [documentId],
  );
  if (!access || access.bypass) return rows;
  const out: BinderRow[] = [];
  for (const r of rows) if (!(await binderHiddenFrom(tdb, access, r.id))) out.push(r);
  return out;
}

// ---------------------------------------------------------------------------
// Binder page: detail, outline, viewer
// ---------------------------------------------------------------------------

export interface BinderDetail {
  binder: BinderRow;
  /** Root first, the binder itself last. */
  breadcrumbs: Array<Pick<BinderRow, "id" | "name" | "section_number">>;
  root_id: number;
  /** The ROOT's flag — it governs the whole tree. */
  show_section_numbers: boolean;
  thumbnail: { document_id: number; asset_id: number | null; mime_type: string | null } | null;
  context_labels: { brand: string | null; molecule: string | null; therapy_area: string | null };
  /**
   * The defaults a new document created HERE starts from: each field is the
   * binder's own value, else the nearest ancestor's. A section therefore
   * inherits its binder's brand / country unless it sets its own.
   */
  effective_defaults: {
    brand_id: number | null;
    molecule_id: number | null;
    therapy_area_id: number | null;
    target_country: string | null;
  };
  /**
   * Lock state (migration 109). `governing_binder_id` is the locked binder
   * that freezes this one — itself, or an ancestor — or null when editable.
   */
  lock: {
    governing_binder_id: number | null;
    locked_at: string | null;
    locked_by_name: string | null;
    lock_version: number;
  };
  /** "Last filed by / at" (migration 110). */
  auto_filing: { last_at: string | null; last_by_name: string | null };
  /**
   * Lifecycle (migration 113) of the TOP-LEVEL binder, which a section follows,
   * plus who archived it and why when archived.
   */
  lifecycle: {
    status: BinderLifecycleStatus;
    root_id: number;
    archived_at: string | null;
    archived_by_name: string | null;
    archive_reason: string | null;
  };
}

export async function getBinderDetail(
  tdb: TenantDb,
  binderId: number,
  opts: { canReadDocument?: (documentId: number) => Promise<boolean> } = {},
): Promise<BinderDetail> {
  const binder = await requireBinder(tdb, binderId);
  const chain = await ancestorChain(tdb, binderId);
  const crumbs: BinderDetail["breadcrumbs"] = [];
  const effective: BinderDetail["effective_defaults"] = {
    brand_id: null, molecule_id: null, therapy_area_id: null, target_country: null,
  };
  for (const id of [...chain].reverse()) {
    const b = id === binderId ? binder : await getBinder(tdb, id);
    if (!b) continue;
    crumbs.push({ id: b.id, name: b.name, section_number: b.section_number });
    // Root first, so a nearer binder's own value overrides an ancestor's.
    if (b.brand_id !== null) effective.brand_id = b.brand_id;
    if (b.molecule_id !== null) effective.molecule_id = b.molecule_id;
    if (b.therapy_area_id !== null) effective.therapy_area_id = b.therapy_area_id;
    if (b.target_country !== null) effective.target_country = b.target_country;
  }
  const rootId = crumbs[0]?.id ?? binderId;
  const root = rootId === binderId ? binder : await getBinder(tdb, rootId);

  let thumbnail: BinderDetail["thumbnail"] = null;
  if (binder.thumbnail_document_id && (!opts.canReadDocument || (await opts.canReadDocument(binder.thumbnail_document_id)))) {
    const asset = (await previewAssetsFor(tdb, [binder.thumbnail_document_id])).get(binder.thumbnail_document_id);
    thumbnail = {
      document_id: binder.thumbnail_document_id,
      asset_id: asset?.thumbId ?? null,
      mime_type: asset?.thumbMime ?? null,
    };
  }
  const label = async (table: string, col: string, id: number | null): Promise<string | null> => {
    if (id === null) return null;
    const r = await tdb.get<{ v: string }>(`SELECT ${col} AS v FROM ${table} WHERE id = ?`, [id]);
    return r?.v ?? null;
  };
  return {
    binder,
    breadcrumbs: crumbs,
    root_id: rootId,
    show_section_numbers: root?.show_section_numbers ?? true,
    thumbnail,
    context_labels: {
      brand: await label("brands", "name", effective.brand_id),
      molecule: await label("molecules", "inn_name", effective.molecule_id),
      therapy_area: await label("therapy_areas", "name", effective.therapy_area_id),
    },
    effective_defaults: effective,
    lock: await lockInfo(tdb, binderId, binder),
    auto_filing: {
      last_at: binder.last_auto_filed_at,
      last_by_name: binder.last_auto_filed_by
        ? (await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [binder.last_auto_filed_by]))?.name ?? null
        : null,
    },
    lifecycle: {
      status: root?.lifecycle_status ?? binder.lifecycle_status,
      root_id: rootId,
      archived_at: root?.archived_at ?? null,
      archived_by_name: root?.archived_by
        ? (await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [root.archived_by]))?.name ?? null
        : null,
      archive_reason: root?.archive_reason ?? null,
    },
  };
}

async function lockInfo(tdb: TenantDb, binderId: number, binder: BinderRow): Promise<BinderDetail["lock"]> {
  const governing = await lockingBinder(tdb, binderId);
  const gov = governing === null ? null : governing === binderId ? binder : await getBinder(tdb, governing);
  const who = gov?.locked_by
    ? (await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [gov.locked_by]))?.name ?? null
    : null;
  return {
    governing_binder_id: governing,
    locked_at: gov?.locked_at ?? null,
    locked_by_name: who,
    lock_version: binder.lock_version,
  };
}

export interface OutlineMember {
  member_id: number;
  binder_id: number;
  position: number;
  added_at: string;
  document_id: number;
  document_number: string;
  title: string;
  current_stage_name: string | null;
  document_state_name: string | null;
  document_state_color: string | null;
  brand_name: string | null;
  document_type_label: string | null;
  is_disabled: number;
  /** Version binding (migration 109): NULL = unbound (shows latest). */
  bound_version_id: number | null;
  bound_major: number | null;
  bound_minor: number | null;
  /** The document's current version label, for unbound rows. */
  current_major: number | null;
  current_minor: number | null;
  /** 'manual' or 'auto' (migration 110). */
  origin: "manual" | "auto";
  /** Who filed it — they may take it back out without binder manage rights. */
  added_by: number;
}

export interface PlannedSlot {
  id: number;
  binder_id: number;
  title: string;
  object_type_id: number | null;
  document_type_id: number | null;
  document_type_label: string | null;
  position: number;
  resulting_document_id: number | null;
}

export interface OutlineSection extends BinderRow {
  /** Unfilled planned-document placeholders (migration 110). */
  planned: PlannedSlot[];
  depth: number;
  direct_count: number;
  recursive_count: number;
  /** First page of direct members (BINDER_SECTION_PAGE_SIZE). */
  members: OutlineMember[];
  member_total: number;
  /** True when this section (or a document in it) matched the outline search. */
  matched?: boolean;
}

const MEMBER_SELECT = `
  SELECT m.id AS member_id, m.binder_id, m.position, m.added_at, m.added_by,
         d.id AS document_id, d.document_number, d.title, d.is_disabled,
         st.name AS current_stage_name, ds.name AS document_state_name, ds.color AS document_state_color,
         br.name AS brand_name, ct.type_label AS document_type_label,
         m.bound_version_id, bv.major_version AS bound_major, bv.minor_version AS bound_minor, m.origin,
         cv.major_version AS current_major, cv.minor_version AS current_minor
    FROM document_binder_members m
    JOIN documents d ON d.id = m.document_id
    LEFT JOIN stages st ON st.id = d.current_stage_id
    LEFT JOIN document_states ds ON ds.id = st.document_state_id
    LEFT JOIN brands br ON br.id = d.brand_id
    LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
    LEFT JOIN document_versions bv ON bv.id = m.bound_version_id
    LEFT JOIN document_versions cv ON cv.id = d.current_version_id`;

/**
 * The whole outline of `binderId` (the binder and every section beneath it),
 * depth-first in position order, each section with its caller-visible direct
 * and recursive counts and the first page of its direct members.
 *
 * `q` narrows the outline to sections whose name / number match and to
 * documents whose number / title match (plus the sections leading to them).
 * It does NOT search document content — that is the Library's full-text
 * search, not an outline filter.
 */
export async function getBinderOutline(
  tdb: TenantDb,
  binderId: number,
  visibility: VisibilityContext,
  opts: { q?: string; pageSize?: number; access?: BinderAccess } = {},
): Promise<{ sections: OutlineSection[]; q: string | null }> {
  assertPredicate(visibility);
  await requireBinder(tdb, binderId);
  const pageSize = Math.min(Math.max(Math.floor(opts.pageSize ?? BINDER_SECTION_PAGE_SIZE) || BINDER_SECTION_PAGE_SIZE, 1), 200);
  // Sections hidden from the caller (and everything under them) are not walked.
  const scope = await binderSubtreeIds(tdb, binderId, opts.access);
  const binders = await tdb.all<BinderRow>(
    `SELECT ${BINDER_COLUMNS} FROM document_binders
      WHERE id IN (${scope.map(() => "?").join(",")})
      ORDER BY ${BINDER_ORDER}`,
    scope,
  );
  const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
  const members = await tdb.all<OutlineMember>(
    `${MEMBER_SELECT}
      WHERE m.binder_id IN (${scope.map(() => "?").join(",")}) AND ${pred}
      ORDER BY m.binder_id, m.position ASC, m.id ASC`,
    [...scope, ...params],
  );

  const plannedRows = await tdb.all<PlannedSlot>(
    `SELECT p.id, p.binder_id, p.title, p.object_type_id, p.document_type_id, ct.type_label AS document_type_label,
            p.position, p.resulting_document_id
       FROM binder_planned_documents p
       LEFT JOIN content_taxonomy ct ON ct.id = p.document_type_id
      WHERE p.binder_id IN (${scope.map(() => "?").join(",")}) AND p.resulting_document_id IS NULL
      ORDER BY p.binder_id, p.position, p.id`,
    scope,
  );
  const plannedBy = new Map<number, PlannedSlot[]>();
  for (const p of plannedRows) plannedBy.set(Number(p.binder_id), [...(plannedBy.get(Number(p.binder_id)) ?? []), p]);

  const q = (opts.q ?? "").trim().toLowerCase();
  const membersBy = new Map<number, OutlineMember[]>();
  for (const m of members) {
    if (q && !`${m.document_number} ${m.title}`.toLowerCase().includes(q)) continue;
    const list = membersBy.get(Number(m.binder_id)) ?? [];
    list.push({ ...m, binder_id: Number(m.binder_id), document_id: Number(m.document_id) });
    membersBy.set(Number(m.binder_id), list);
  }
  // Unfiltered counts: the numbers in parentheses describe the section, not
  // the search.
  const directDocs = new Map<number, Set<number>>();
  for (const m of members) {
    const s = directDocs.get(Number(m.binder_id)) ?? new Set<number>();
    s.add(Number(m.document_id));
    directDocs.set(Number(m.binder_id), s);
  }

  const children = new Map<number | null, BinderRow[]>();
  for (const b of binders) {
    const key = b.id === binderId ? null : b.parent_binder_id;
    const list = children.get(key) ?? [];
    list.push(b);
    children.set(key, list);
  }
  const root = binders.find((b) => b.id === binderId)!;

  const out: OutlineSection[] = [];
  const recursiveDocs = (id: number, seen: Set<number>, guard: number): Set<number> => {
    const acc = new Set<number>(directDocs.get(id) ?? []);
    if (guard > MAX_BINDER_DEPTH + 1) return acc;
    for (const c of children.get(id) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      for (const d of recursiveDocs(c.id, seen, guard + 1)) acc.add(d);
    }
    return acc;
  };
  const visit = (b: BinderRow, depth: number, seen: Set<number>): boolean => {
    const idx = out.length;
    const list = membersBy.get(b.id) ?? [];
    const selfMatch = !!q && `${b.section_number ?? ""} ${b.name}`.toLowerCase().includes(q);
    out.push({
      ...b,
      planned: q ? [] : (plannedBy.get(b.id) ?? []),
      depth,
      direct_count: directDocs.get(b.id)?.size ?? 0,
      recursive_count: recursiveDocs(b.id, new Set([b.id]), 1).size,
      members: list.slice(0, pageSize),
      member_total: list.length,
      ...(q ? { matched: selfMatch || list.length > 0 } : {}),
    });
    let anyChild = false;
    if (depth <= MAX_BINDER_DEPTH) {
      for (const c of children.get(b.id) ?? []) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        if (visit(c, depth + 1, seen)) anyChild = true;
      }
    }
    const keep = !q || selfMatch || list.length > 0 || anyChild;
    if (!keep) out.splice(idx);
    return keep;
  };
  visit(root, 0, new Set([root.id]));
  return { sections: out, q: q || null };
}

/** One page of a section's direct members, in position order (outline paging). */
export async function listSectionMembers(
  tdb: TenantDb,
  binderId: number,
  visibility: VisibilityContext,
  page: number,
  perPage = BINDER_SECTION_PAGE_SIZE,
): Promise<{ members: OutlineMember[]; total: number; page: number; per_page: number }> {
  assertPredicate(visibility);
  await requireBinder(tdb, binderId);
  const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
  const size = Math.min(Math.max(Math.floor(perPage) || BINDER_SECTION_PAGE_SIZE, 1), 200);
  const p = Math.max(1, Math.floor(page) || 1);
  const total = Number((await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM document_binder_members m JOIN documents d ON d.id = m.document_id
      WHERE m.binder_id = ? AND ${pred}`,
    [binderId, ...params],
  ))?.n ?? 0);
  const members = await tdb.all<OutlineMember>(
    `${MEMBER_SELECT}
      WHERE m.binder_id = ? AND ${pred}
      ORDER BY m.position ASC, m.id ASC
      LIMIT ${size} OFFSET ${(p - 1) * size}`,
    [binderId, ...params],
  );
  return { members, total, page: p, per_page: size };
}

/**
 * Newest version of every asset family per document — the same pick the cart
 * and the documents list use. `preview*` is the newest file (what the
 * multi-document viewer renders); `thumb*` prefers an image, then video, then
 * PDF.
 */
export async function previewAssetsFor(
  tdb: TenantDb,
  ids: number[],
): Promise<Map<number, { previewId: number; previewMime: string; previewName: string; thumbId: number | null; thumbMime: string | null }>> {
  const out = new Map<number, { previewId: number; previewMime: string; previewName: string; thumbId: number | null; thumbMime: string | null }>();
  if (ids.length === 0) return out;
  const assets = await tdb.all<{ document_id: number; id: number; mime_type: string; file_name: string }>(
    `SELECT a.document_id, a.id, a.mime_type, a.file_name FROM assets a
      WHERE a.document_id IN (${ids.map(() => "?").join(",")})
        AND a.asset_version = (
          SELECT MAX(v.asset_version) FROM assets v
           WHERE COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
      ORDER BY a.id ASC`,
    ids,
  );
  const rank = (m: string) => (m.startsWith("image/") ? 3 : m.startsWith("video/") ? 2 : m === "application/pdf" ? 1 : 0);
  for (const a of assets) {
    const docId = Number(a.document_id);
    const cur = out.get(docId);
    const next = {
      previewId: Number(a.id), previewMime: a.mime_type, previewName: a.file_name,
      thumbId: cur?.thumbId ?? null, thumbMime: cur?.thumbMime ?? null,
    };
    const r = rank(a.mime_type);
    if (r > 0 && !(cur?.thumbMime && rank(cur.thumbMime) > r)) {
      next.thumbId = Number(a.id);
      next.thumbMime = a.mime_type;
    }
    out.set(docId, next);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Files as of a document version (version binding, migration 109)
// ---------------------------------------------------------------------------

export interface PinnedAssetRow {
  id: number;
  document_id: number;
  file_name: string;
  file_path: string;
  mime_type: string;
  storage_provider: string | null;
  uploaded_by: number | null;
  is_locked: number;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  file_size: number | null;
  asset_version: number;
  version_major: number | null;
  version_minor: number | null;
  root_asset_id: number | null;
}

/**
 * The document's files as they stood at `versionId`: for every asset family,
 * the newest asset row uploaded under that document version or an earlier
 * one (by version_number). Rows with no document_version_id are excluded —
 * they cannot be placed in time.
 */
export async function filesAsOfVersion(
  tdb: TenantDb,
  documentId: number,
  versionId: number,
): Promise<PinnedAssetRow[]> {
  return tdb.all<PinnedAssetRow>(
    `SELECT a.id, a.document_id, a.file_name, a.file_path, a.mime_type, a.storage_provider, a.uploaded_by,
            a.is_locked, a.watermarked_file_path, a.converted_pdf_path, a.conversion_status,
            a.file_size, a.asset_version, a.version_major, a.version_minor, a.root_asset_id
       FROM assets a
       JOIN document_versions av ON av.id = a.document_version_id
      WHERE a.document_id = ?
        AND av.version_number <= (SELECT tv.version_number FROM document_versions tv WHERE tv.id = ? AND tv.document_id = ?)
        AND a.asset_version = (
          SELECT MAX(v.asset_version) FROM assets v
            JOIN document_versions vv ON vv.id = v.document_version_id
           WHERE COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id)
             AND vv.version_number <= (SELECT tv2.version_number FROM document_versions tv2 WHERE tv2.id = ? AND tv2.document_id = ?))
      ORDER BY a.id DESC`,
    [documentId, versionId, documentId, versionId, documentId],
  );
}

export interface ViewerItem {
  document_id: number;
  document_number: string;
  title: string;
  current_stage_name: string | null;
  binder_id: number;
  /** Set when the member is bound; the preview is then that version's file. */
  bound_version_id: number | null;
  preview_asset_id: number | null;
  preview_mime_type: string | null;
  preview_file_name: string | null;
}

/**
 * "View all documents" — one page (25) of the binder's (or section's)
 * caller-visible documents in outline order (section by section, position
 * within section), each with the file the viewer should render. Files are
 * fetched by the client through GET /api/assets/:id/file, the gated, audited,
 * watermark-applying endpoint every other viewer uses.
 */
export async function listViewerPage(
  tdb: TenantDb,
  binderId: number,
  visibility: VisibilityContext,
  opts: { includeDescendants: boolean; page: number; access?: BinderAccess },
): Promise<{ items: ViewerItem[]; total: number; page: number; per_page: number }> {
  assertPredicate(visibility);
  const outline = await getBinderOutline(tdb, binderId, visibility, { pageSize: 200, access: opts.access });
  const order: Array<{ binder_id: number; document_id: number; bound_version_id: number | null }> = [];
  const seen = new Set<number>();
  const sections = opts.includeDescendants ? outline.sections : outline.sections.slice(0, 1);
  for (const s of sections) {
    // The outline carries at most one page of members per section; fetch the
    // rest of a long section explicitly so the viewer covers every document.
    let list = s.members;
    if (s.member_total > list.length) {
      list = (await listSectionMembers(tdb, s.id, visibility, 1, 200)).members;
      for (let p = 2; list.length < s.member_total && p <= 100; p++) {
        list = list.concat((await listSectionMembers(tdb, s.id, visibility, p, 200)).members);
      }
    }
    for (const m of list) {
      const id = Number(m.document_id);
      if (seen.has(id)) continue;
      seen.add(id);
      order.push({ binder_id: s.id, document_id: id, bound_version_id: m.bound_version_id === null ? null : Number(m.bound_version_id) });
    }
  }
  const total = order.length;
  const page = Math.max(1, Math.floor(opts.page) || 1);
  const slice = order.slice((page - 1) * BINDER_VIEWER_PAGE_SIZE, page * BINDER_VIEWER_PAGE_SIZE);
  const ids = slice.map((s) => s.document_id);
  const docs = ids.length === 0 ? [] : await tdb.all<{ id: number; document_number: string; title: string; current_stage_name: string | null }>(
    `SELECT d.id, d.document_number, d.title, st.name AS current_stage_name
       FROM documents d LEFT JOIN stages st ON st.id = d.current_stage_id
      WHERE d.id IN (${ids.map(() => "?").join(",")})`,
    ids,
  );
  const byId = new Map(docs.map((d) => [Number(d.id), d]));
  const previews = await previewAssetsFor(tdb, ids);
  // A BOUND member previews the file as of its bound version; an unbound one
  // the latest file.
  const pinned = new Map<string, PinnedAssetRow | null>();
  for (const s of slice) {
    if (s.bound_version_id === null) continue;
    const files = await filesAsOfVersion(tdb, s.document_id, s.bound_version_id);
    pinned.set(`${s.binder_id}:${s.document_id}`, files[0] ?? null);
  }
  const items: ViewerItem[] = slice.flatMap((s) => {
    const d = byId.get(s.document_id);
    if (!d) return [];
    const key = `${s.binder_id}:${s.document_id}`;
    if (pinned.has(key)) {
      const f = pinned.get(key);
      return [{
        document_id: s.document_id,
        document_number: d.document_number,
        title: d.title,
        current_stage_name: d.current_stage_name,
        binder_id: s.binder_id,
        bound_version_id: s.bound_version_id,
        preview_asset_id: f?.id ?? null,
        preview_mime_type: f?.mime_type ?? null,
        preview_file_name: f?.file_name ?? null,
      }];
    }
    const p = previews.get(s.document_id);
    return [{
      document_id: s.document_id,
      document_number: d.document_number,
      title: d.title,
      current_stage_name: d.current_stage_name,
      binder_id: s.binder_id,
      bound_version_id: null,
      preview_asset_id: p?.previewId ?? null,
      preview_mime_type: p?.previewMime ?? null,
      preview_file_name: p?.previewName ?? null,
    }];
  });
  return { items, total, page, per_page: BINDER_VIEWER_PAGE_SIZE };
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

/**
 * File a document into a binder.
 *
 * The canRead() gate is the security control and it is NOT optional: filing a
 * document into a binder makes its number and title visible in that binder's
 * listing to everyone who can read it, so a user who cannot read the document
 * must not be able to put it there.
 *
 * A legal hold on the document does NOT block filing — see the module header.
 *
 * Returns true when a new membership row was created, false when the document
 * was already filed there (idempotent — re-filing is not an error).
 */
export async function addDocumentToBinder(
  tdb: TenantDb,
  opts: {
    binderId: number;
    documentId: number;
    addedBy: number;
    userRoleIds: number[];
  },
): Promise<boolean> {
  await requireBinder(tdb, opts.binderId);
  await assertBinderUnlocked(tdb, opts.binderId);

  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [
    opts.documentId,
  ]);
  if (!doc) {
    throw new BinderValidationError("document_not_found", "That document does not exist.");
  }
  if (!(await canRead(tdb, opts.userRoleIds, doc, opts.addedBy))) {
    throw new BinderValidationError(
      "document_not_readable",
      "You do not have access to that document.",
    );
  }

  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM document_binder_members WHERE binder_id = ? AND document_id = ?",
    [opts.binderId, opts.documentId],
  );
  if (existing) return false;

  const position = await nextMemberPosition(tdb, opts.binderId);
  await tdb.run(
    "INSERT INTO document_binder_members (binder_id, document_id, added_by, position) VALUES (?, ?, ?, ?)",
    [opts.binderId, opts.documentId, opts.addedBy, position],
  );
  await activateDraftChain(tdb, opts.binderId, opts.addedBy);
  return true;
}

/**
 * Unfile a document. Returns the number of rows removed (0 or 1).
 *
 * No canRead gate: removing a membership row destroys no document and reveals
 * nothing — a caller who cannot read the document gets `0` back only if the
 * row does not exist; the route answers 404 either way. WHO may remove is the
 * route's job (binderPermissions.assertCanRemoveMember: a binder manager or
 * the user who filed the document).
 */
export async function removeDocumentFromBinder(
  tdb: TenantDb,
  binderId: number,
  documentId: number,
): Promise<number> {
  if (await getBinder(tdb, binderId)) await assertBinderUnlocked(tdb, binderId);
  const res = await tdb.run(
    "DELETE FROM document_binder_members WHERE binder_id = ? AND document_id = ?",
    [binderId, documentId],
  );
  return res.changes;
}

/**
 * Move a document from one binder to another in ONE statement, so there is no
 * moment at which it is filed in neither (or, for a racing reader, both).
 *
 *   - Not yet in the target: the membership row is re-pointed (UPDATE), and
 *     lands at the end of the target.
 *   - Already in the target: the source row is deleted; the result reports
 *     `already_in_target`.
 *
 * canRead is checked exactly as for filing: moving a document makes it appear
 * in a binder it was not in before.
 */
export async function moveDocumentBetweenBinders(
  tdb: TenantDb,
  opts: {
    fromBinderId: number;
    toBinderId: number;
    documentId: number;
    userId: number;
    userRoleIds: number[];
  },
): Promise<{ moved: boolean; already_in_target: boolean }> {
  if (opts.fromBinderId === opts.toBinderId) {
    throw new BinderValidationError("same_binder", "The document is already in that binder.");
  }
  await requireBinder(tdb, opts.fromBinderId);
  await requireBinder(tdb, opts.toBinderId);
  await assertBinderUnlocked(tdb, opts.fromBinderId);
  await assertBinderUnlocked(tdb, opts.toBinderId);
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [opts.documentId]);
  if (!doc) throw new BinderValidationError("document_not_found", "That document does not exist.");
  if (!(await canRead(tdb, opts.userRoleIds, doc, opts.userId))) {
    throw new BinderValidationError("document_not_readable", "You do not have access to that document.");
  }
  const source = await tdb.get<{ id: number }>(
    "SELECT id FROM document_binder_members WHERE binder_id = ? AND document_id = ?",
    [opts.fromBinderId, opts.documentId],
  );
  if (!source) throw new BinderValidationError("member_not_found", "That document is not filed in the source binder.");
  const inTarget = await tdb.get<{ id: number }>(
    "SELECT id FROM document_binder_members WHERE binder_id = ? AND document_id = ?",
    [opts.toBinderId, opts.documentId],
  );
  if (inTarget) {
    await tdb.run("DELETE FROM document_binder_members WHERE id = ?", [source.id]);
    return { moved: true, already_in_target: true };
  }
  const position = await nextMemberPosition(tdb, opts.toBinderId);
  try {
    await tdb.run(
      // A document a person moves is filed by that person: it becomes a MANUAL
      // member of the target, so auto-filing will never pull it back out.
      "UPDATE document_binder_members SET binder_id = ?, position = ?, added_by = ?, added_at = now(), origin = 'manual' WHERE id = ?",
      [opts.toBinderId, position, opts.userId, source.id],
    );
  } catch (e) {
    // A concurrent filing into the target won the unique index: the document
    // is in the target either way, so finish the move by dropping the source.
    if ((e as { code?: string }).code === "23505") {
      await tdb.run("DELETE FROM document_binder_members WHERE id = ?", [source.id]);
      return { moved: true, already_in_target: true };
    }
    throw e;
  }
  // Filing into a draft binder by moving a document there activates it too.
  await activateDraftChain(tdb, opts.toBinderId, opts.userId);
  return { moved: true, already_in_target: false };
}

/**
 * Bulk-file many documents into one binder.
 *
 * Per-document canRead, exactly as the single-document path: a bulk action is
 * not a way around an authorisation check. Unreadable ids are skipped and
 * counted rather than failing the whole request. `onAdded` is called for each
 * document that got a NEW membership, so the caller can audit each one.
 */
export async function addDocumentsToBinder(
  tdb: TenantDb,
  opts: {
    binderId: number;
    documentIds: number[];
    addedBy: number;
    userRoleIds: number[];
    onAdded?: (documentId: number) => Promise<void> | void;
  },
): Promise<{ added: number; alreadyPresent: number; skipped: number }> {
  let added = 0;
  let alreadyPresent = 0;
  let skipped = 0;
  for (const documentId of opts.documentIds) {
    try {
      const created = await addDocumentToBinder(tdb, { ...opts, documentId });
      if (created) { added++; await opts.onAdded?.(documentId); }
      else alreadyPresent++;
    } catch (e) {
      if (
        e instanceof BinderValidationError &&
        (e.code === "document_not_readable" || e.code === "document_not_found")
      ) {
        skipped++;
        continue;
      }
      throw e;
    }
  }
  return { added, alreadyPresent, skipped };
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface BinderAuditActor {
  actorId: number | null;
  tenantId: number;
  actorType?: "user" | "system";
  ipAddress?: string | null;
  userAgent?: string | null;
  source?: "api" | "system";
}

/**
 * Audit one membership change TWICE: once against the binder (the binder's
 * own history) and once against the DOCUMENT (target_type 'document', so the
 * change appears on that document's Audit tab — services/documentAuditTrail.ts
 * selects exactly target_type = 'document' rows for it).
 */
export async function auditBinderMembership(
  rawDb: Db,
  actor: BinderAuditActor,
  entry: {
    action: string;
    binderId: number;
    documentId: number;
    after?: Record<string, unknown>;
    before?: Record<string, unknown>;
  },
): Promise<void> {
  const base = {
    actorId: actor.actorId,
    actorType: actor.actorType ?? ("user" as const),
    tenantId: actor.tenantId,
    module: "documents",
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
    source: actor.source ?? ("api" as const),
  };
  await writeAudit(rawDb, {
    ...base,
    action: entry.action,
    targetType: "document_binders",
    targetId: entry.binderId,
    before: entry.before,
    after: { document_id: entry.documentId, ...(entry.after ?? {}) },
  }).catch(() => undefined);
  await writeAudit(rawDb, {
    ...base,
    action: entry.action,
    targetType: "document",
    targetId: entry.documentId,
    before: entry.before,
    after: { binder_id: entry.binderId, ...(entry.after ?? {}) },
  }).catch(() => undefined);
}
