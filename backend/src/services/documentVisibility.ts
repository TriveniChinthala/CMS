/**
 * SQL form of the document read rules.
 *
 * `canRead` in services/document.ts decides visibility one document at a time,
 * firing ~8-10 queries per document. That is correct but O(N) in the size of the
 * tenant's library, which makes a paginated list impossible: you cannot ask for
 * "page 3 of the documents this user may see" without first authorising every
 * document in the tenant.
 *
 * This module expresses the same rules as a single WHERE predicate so the
 * database can do the filtering, counting and paging.
 *
 * It is a SECOND implementation of the same policy, which is a real hazard — if
 * the two drift, documents either leak or vanish. `tests/documentVisibility.test.ts`
 * pins them together by asserting agreement over every (document, user) pair in
 * a fixture. Treat a failure there as a policy bug, never as a test to relax.
 *
 * The rules, mirroring canRead exactly:
 *
 *   Path 0   tenant-admin              -> sees everything (no predicate)
 *   Narrowing gates, ALL must hold:
 *     not disabled                     -> is_disabled = 0 (CMS-87)
 *     brand scope                      -> brand_id present AND in the set
 *     category scope                   -> category_id present AND in the set
 *     division scope                   -> division_id NULL (Common) or in the set
 *     content-type scope               -> content_type in the set
 *   Granting paths, ANY one suffices:
 *     D  creator                       -> created_by = me
 *     B  owner of the current stage    -> stage.owner_role_id in my roles
 *     A/C any stage permission         -> stage_permissions row for my roles
 *     5  prior transition actor        -> I performed a transition on this doc
 *
 * External designers are deliberately NOT handled here: their gate
 * (externalDesignerCanAccess) depends on per-document involvement that does not
 * reduce cleanly to a predicate. Callers must check `usePredicate` and fall back
 * to the per-document path for them.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  getBrandScopeForUser,
  getCategoryScopeForUser,
  getDivisionScopeForUser,
  getContentTypeScopeForUser,
  isTenantAdmin,
} from "./document.js";
import { getDesignerContext } from "./designer.js";

export interface VisibilityContext {
  /** False when the caller must fall back to per-document canRead. */
  usePredicate: boolean;
  isTenantAdmin: boolean;
  isExternalDesigner: boolean;
  brandIds: number[] | null;
  categoryIds: number[] | null;
  divisionIds: number[] | null;
  contentTypes: string[] | null;
  userId: number;
  userRoleIds: number[];
}

/**
 * Resolve everything that depends only on the user — once per request rather
 * than once per document. These are the same scope helpers canReadNormal calls,
 * plus the admin and external-designer checks.
 */
export async function resolveVisibility(
  tdb: TenantDb,
  userId: number,
  userRoleIds: number[],
): Promise<VisibilityContext> {
  const [admin, designerCtx, brandIds, categoryIds, divisionIds, contentTypes] = await Promise.all([
    isTenantAdmin(tdb, userRoleIds),
    getDesignerContext(tdb, userId),
    getBrandScopeForUser(tdb, userId),
    getCategoryScopeForUser(tdb, userId),
    getDivisionScopeForUser(tdb, userId),
    getContentTypeScopeForUser(tdb, userId),
  ]);

  const isExternalDesigner = designerCtx.isExternalDesigner;
  return {
    // Admins are fine on the fast path (they simply have no predicate).
    // External designers are not — their rule is per-document.
    usePredicate: !isExternalDesigner,
    isTenantAdmin: admin,
    isExternalDesigner,
    brandIds,
    categoryIds,
    divisionIds,
    contentTypes,
    userId,
    userRoleIds,
  };
}

/**
 * Build the WHERE fragment for a documents query aliased as `alias`.
 *
 * ALWAYS returns a parenthesised expression. This is not cosmetic: tenantDb
 * appends `AND <table>.tenant_id = N` to the top level of the WHERE clause, and
 * because AND binds tighter than OR, an unparenthesised top-level OR would
 * leave the first branch with no tenant filter at all.
 *
 * Returns `(1=1)` for tenant admins — still a valid, parenthesised fragment, so
 * callers need no special case.
 *
 * `rawTenantId` is for the handful of callers that must run against the raw
 * `Db` rather than the tenantDb wrapper, because the wrapper's SQL parser
 * cannot read the query they need (full-text `@@`, jsonb casts — see
 * services/dam/asset-library.ts for the same trade). Those callers get no
 * automatic tenant injection at all, so pass the tenant id here and the
 * fragment scopes the documents table AND every correlated subquery inside it.
 * The id is inlined as a numeric literal, exactly as tenantDb's own rewriter
 * does, so it cannot disturb the caller's parameter ordering.
 */
export function buildVisibilityPredicate(
  v: VisibilityContext,
  alias = "d",
  rawTenantId?: number,
): { sql: string; params: unknown[] } {
  // A non-integer here would be inlined straight into SQL, so refuse it rather
  // than emit a fragment with a broken (or attacker-chosen) tenant clause.
  if (rawTenantId !== undefined && !Number.isInteger(rawTenantId)) {
    throw new Error("buildVisibilityPredicate: rawTenantId must be an integer");
  }
  const tenantScope = (table: string): string =>
    rawTenantId === undefined ? "" : ` AND ${table}.tenant_id = ${rawTenantId}`;

  if (v.isTenantAdmin) {
    return {
      sql: rawTenantId === undefined ? "(1=1)" : `(${alias}.tenant_id = ${rawTenantId})`,
      params: [],
    };
  }

  const a = alias;
  const parts: string[] = [];
  const params: unknown[] = [];
  if (rawTenantId !== undefined) parts.push(`${a}.tenant_id = ${rawTenantId}`);

  // --- narrowing gates -----------------------------------------------------

  // CMS-87 — a disabled document is invisible to every non-admin, matching
  // canReadNormal's unconditional gate.
  parts.push(`${a}.is_disabled = 0`);

  if (v.brandIds !== null) {
    if (v.brandIds.length === 0) {
      // Scoped to no brands at all: canRead rejects every document.
      parts.push("1=0");
    } else {
      // A NULL brand_id is excluded when scoped, matching canReadNormal.
      parts.push(
        `(${a}.brand_id IS NOT NULL AND ${a}.brand_id IN (${v.brandIds.map(() => "?").join(",")}))`,
      );
      params.push(...v.brandIds);
    }
  }

  // Roadmap #12 — category DAC. Same shape as brand above, including the
  // NULL exclusion: a category-scoped user cannot see an uncategorised
  // document, which is what canReadNormal's category gate also decides.
  // documentVisibility.test.ts asserts the two agree document-by-document.
  if (v.categoryIds !== null) {
    if (v.categoryIds.length === 0) {
      parts.push("1=0");
    } else {
      parts.push(
        `(${a}.category_id IS NOT NULL AND ${a}.category_id IN (${v.categoryIds.map(() => "?").join(",")}))`,
      );
      params.push(...v.categoryIds);
    }
  }

  if (v.divisionIds !== null) {
    if (v.divisionIds.length === 0) {
      // NULL division = Common = visible to everyone, so only those survive.
      parts.push(`${a}.division_id IS NULL`);
    } else {
      parts.push(
        `(${a}.division_id IS NULL OR ${a}.division_id IN (${v.divisionIds.map(() => "?").join(",")}))`,
      );
      params.push(...v.divisionIds);
    }
  }

  if (v.contentTypes !== null) {
    if (v.contentTypes.length === 0) {
      parts.push("1=0");
    } else {
      parts.push(`${a}.content_type IN (${v.contentTypes.map(() => "?").join(",")})`);
      params.push(...v.contentTypes);
    }
  }

  // --- granting paths (any one suffices) -----------------------------------

  const grants: string[] = [`${a}.created_by = ?`];
  params.push(v.userId);

  if (v.userRoleIds.length > 0) {
    const rolePh = v.userRoleIds.map(() => "?").join(",");
    // B — owner of the current stage
    grants.push(
      `EXISTS (SELECT 1 FROM stages s WHERE s.id = ${a}.current_stage_id AND s.owner_role_id IN (${rolePh})${tenantScope("s")})`,
    );
    params.push(...v.userRoleIds);
    // A (view) / C (any action) — any allowed permission on the current stage
    grants.push(
      `EXISTS (SELECT 1 FROM stage_permissions sp WHERE sp.stage_id = ${a}.current_stage_id AND sp.allowed = 1 AND sp.role_id IN (${rolePh})${tenantScope("sp")})`,
    );
    params.push(...v.userRoleIds);
  }

  // 5 — a prior transition actor keeps a lifetime view grant
  grants.push(
    `EXISTS (SELECT 1 FROM document_transitions dt WHERE dt.document_id = ${a}.id AND dt.performed_by = ?${tenantScope("dt")})`,
  );
  params.push(v.userId);

  parts.push(`(${grants.join(" OR ")})`);

  return { sql: `(${parts.join(" AND ")})`, params };
}
