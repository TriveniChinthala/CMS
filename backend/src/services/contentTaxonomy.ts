/**
 * The content taxonomy as a tree (F9).
 *
 * ---------------------------------------------------------------------------
 * THE SHAPE OF THE TREE, AND WHY IT IS NOT PURELY parent_id
 * ---------------------------------------------------------------------------
 * The top level is the real `category` column (Material / Reference /
 * Component / Template). Beneath each category sit that category's real rows,
 * and beneath a row sit any rows an administrator has given it as children via
 * parent_id.
 *
 * The categories are NOT rows in content_taxonomy, on purpose. See migration
 * 104's header: content_taxonomy.id is what documents.document_type_id points
 * at, so a synthetic "Material" row would immediately become a choosable
 * document type. Synthesising the category roots here means the tree is a view
 * over the real data and nothing selectable was invented to produce it.
 *
 * ---------------------------------------------------------------------------
 * WITH RECURSIVE, AND WHY IT USES THE RAW DB
 * ---------------------------------------------------------------------------
 * `loadTaxonomyRows` goes through the tenantDb wrapper, which is what scopes it.
 * The recursive descendants/ancestors helpers use tdb.raw WITH AN EXPLICIT
 * tenant_id PREDICATE, because the wrapper's SQL parser does not handle
 * WITH RECURSIVE — the same arrangement services/documentSearch.ts uses for its
 * full-text query, and for the same reason. The predicate is written by hand in
 * both the anchor and the recursive term, so a child in another tenant can never
 * be walked into.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";

export interface TaxonomyRow {
  id: number;
  type_code: string;
  type_label: string;
  description: string | null;
  category: string | null;
  display_order: number;
  is_active: number;
  is_standard: number;
  content_type_flag: string | null;
  parent_id: number | null;
  hierarchy_level: number;
  taxonomy_path: string | null;
  default_lifecycle_id: number | null;
  default_review_path: string | null;
  routing_rules: Record<string, unknown>;
}

export interface TaxonomyNode extends TaxonomyRow {
  children: TaxonomyNode[];
  /** Documents currently using this type — shown in the tree so an admin can
   *  see what a reparent or deactivation would affect. */
  document_count?: number;
}

export interface TaxonomyCategoryNode {
  /** Synthesised: the real `category` value, not a content_taxonomy row. */
  category: string;
  node_count: number;
  children: TaxonomyNode[];
}

export const TAXONOMY_COLUMNS = `id, type_code, type_label, description, category,
        display_order, is_active, is_standard, content_type_flag,
        parent_id, hierarchy_level, taxonomy_path,
        default_lifecycle_id, default_review_path, routing_rules`;

const UNCATEGORISED = "Uncategorised";

export async function loadTaxonomyRows(
  tdb: TenantDb, opts: { activeOnly?: boolean } = {},
): Promise<TaxonomyRow[]> {
  return tdb.all<TaxonomyRow>(
    `SELECT ${TAXONOMY_COLUMNS} FROM content_taxonomy
      ${opts.activeOnly ? "WHERE is_active = 1" : ""}
      ORDER BY display_order ASC, type_label ASC`,
  );
}

/**
 * The tree the admin screen and the cascading picker render.
 *
 * Cycle-safe: a row whose parent chain loops (which the API below refuses to
 * create, but legacy data could hold) is attached at its category root rather
 * than being dropped or recursed forever.
 */
export function buildTaxonomyTree(rows: TaxonomyRow[]): TaxonomyCategoryNode[] {
  const byId = new Map<number, TaxonomyNode>();
  for (const r of rows) {
    byId.set(r.id, {
      ...r,
      routing_rules: normaliseRoutingRules(r.routing_rules),
      children: [],
    });
  }

  const roots: TaxonomyNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parent_id != null ? byId.get(node.parent_id) : undefined;
    // A parent that is missing, is the node itself, or sits in a cycle is
    // treated as no parent — the row still appears, under its category.
    if (parent && parent.id !== node.id && !isAncestorOf(byId, node.id, parent)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const byCategory = new Map<string, TaxonomyNode[]>();
  for (const node of roots) {
    const key = node.category?.trim() || UNCATEGORISED;
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key)!.push(node);
  }

  const sortRec = (nodes: TaxonomyNode[]): void => {
    nodes.sort((a, b) => a.display_order - b.display_order || a.type_label.localeCompare(b.type_label));
    for (const n of nodes) sortRec(n.children);
  };

  const out: TaxonomyCategoryNode[] = [];
  for (const [category, children] of byCategory) {
    sortRec(children);
    out.push({ category, node_count: countNodes(children), children });
  }
  out.sort((a, b) => a.category.localeCompare(b.category));
  return out;
}

function countNodes(nodes: TaxonomyNode[]): number {
  return nodes.reduce((n, node) => n + 1 + countNodes(node.children), 0);
}

/** Would making `candidateParent` the parent of `nodeId` create a cycle? */
function isAncestorOf(
  byId: Map<number, TaxonomyNode>, nodeId: number, candidateParent: TaxonomyNode,
): boolean {
  let cursor: TaxonomyNode | undefined = candidateParent;
  const seen = new Set<number>();
  while (cursor) {
    if (cursor.id === nodeId) return true;
    if (seen.has(cursor.id)) return true; // pre-existing cycle
    seen.add(cursor.id);
    cursor = cursor.parent_id != null ? byId.get(cursor.parent_id) : undefined;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Recursive queries
// ---------------------------------------------------------------------------

/**
 * Every descendant of a node, inclusive. Used to refuse a reparent that would
 * create a cycle, and to recompute paths after one.
 *
 * Raw Db with a hand-written tenant predicate in BOTH terms — see the module
 * header.
 */
export async function descendantIds(
  tdb: TenantDb, tenantId: number, rootId: number,
): Promise<number[]> {
  const rows = await tdb.raw.all<{ id: number }>(
    `WITH RECURSIVE subtree AS (
        SELECT id, parent_id
          FROM content_taxonomy
         WHERE tenant_id = $1 AND id = $2
       UNION ALL
        SELECT c.id, c.parent_id
          FROM content_taxonomy c
          JOIN subtree s ON c.parent_id = s.id
         WHERE c.tenant_id = $1
      )
      SELECT id FROM subtree`,
    [tenantId, rootId],
  );
  return rows.map((r) => r.id);
}

/** A node's ancestor chain, nearest first. Used to build taxonomy_path. */
export async function ancestorChain(
  tdb: TenantDb, tenantId: number, nodeId: number,
): Promise<{ id: number; type_label: string; category: string | null }[]> {
  const rows = await tdb.raw.all<{ id: number; type_label: string; category: string | null; depth: number }>(
    `WITH RECURSIVE chain AS (
        SELECT id, parent_id, type_label, category, 0 AS depth
          FROM content_taxonomy
         WHERE tenant_id = $1 AND id = $2
       UNION ALL
        SELECT p.id, p.parent_id, p.type_label, p.category, chain.depth + 1
          FROM content_taxonomy p
          JOIN chain ON chain.parent_id = p.id
         WHERE p.tenant_id = $1
           -- Guard against a pre-existing cycle in legacy data: a taxonomy is
           -- never more than a handful deep, so this bound can only ever be hit
           -- by a loop.
           AND chain.depth < 20
      )
      SELECT id, type_label, category, depth FROM chain WHERE depth > 0 ORDER BY depth ASC`,
    [tenantId, nodeId],
  );
  return rows.map((r) => ({ id: r.id, type_label: r.type_label, category: r.category }));
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

export type TaxonomyErrorCode =
  | "not_found"
  | "cycle"
  | "self_parent"
  | "cross_category_parent"
  | "invalid_routing_rules"
  | "invalid_lifecycle";

export class TaxonomyError extends Error {
  constructor(public readonly code: TaxonomyErrorCode, message?: string) {
    super(message ?? code);
    this.name = "TaxonomyError";
  }
}

function normaliseRoutingRules(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch { return {}; }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export interface TaxonomyPatch {
  parent_id?: unknown;
  default_lifecycle_id?: unknown;
  default_review_path?: unknown;
  routing_rules?: unknown;
  display_order?: unknown;
}

export async function updateTaxonomyNode(
  tdb: TenantDb, tenantId: number, id: number, patch: TaxonomyPatch,
): Promise<TaxonomyRow> {
  const existing = await tdb.get<TaxonomyRow>(
    `SELECT ${TAXONOMY_COLUMNS} FROM content_taxonomy WHERE id = ?`, [id],
  );
  if (!existing) throw new TaxonomyError("not_found");

  let parentId = existing.parent_id;
  if (patch.parent_id !== undefined) {
    if (patch.parent_id === null || patch.parent_id === "") {
      parentId = null;
    } else {
      const candidate = Number(patch.parent_id);
      if (!Number.isInteger(candidate) || candidate <= 0) throw new TaxonomyError("not_found");
      if (candidate === id) throw new TaxonomyError("self_parent", "a type cannot be its own parent");

      const parent = await tdb.get<TaxonomyRow>(
        `SELECT ${TAXONOMY_COLUMNS} FROM content_taxonomy WHERE id = ?`, [candidate],
      );
      if (!parent) throw new TaxonomyError("not_found", "the chosen parent does not exist");

      // A cycle is refused rather than tolerated, unlike the tree builder which
      // has to cope with whatever is already stored. Checked with the recursive
      // subtree query so a chain of any depth is caught, not just the direct
      // parent.
      const subtree = await descendantIds(tdb, tenantId, id);
      if (subtree.includes(candidate)) {
        throw new TaxonomyError("cycle", "that would make a type a descendant of itself");
      }

      // Nesting across categories would mean a Component filed under a
      // Material, which makes the category column meaningless. Refused, because
      // the category IS the top level of this tree.
      if ((parent.category ?? null) !== (existing.category ?? null)) {
        throw new TaxonomyError(
          "cross_category_parent",
          `a "${existing.category ?? "uncategorised"}" type cannot be nested under a "${parent.category ?? "uncategorised"}" type`,
        );
      }
      parentId = candidate;
    }
  }

  let routingRules = existing.routing_rules;
  if (patch.routing_rules !== undefined) {
    const raw = patch.routing_rules;
    if (typeof raw === "string") {
      if (raw.trim() === "") routingRules = {};
      else {
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("not an object");
          }
          routingRules = parsed as Record<string, unknown>;
        } catch {
          throw new TaxonomyError("invalid_routing_rules", "routing_rules must be a JSON object");
        }
      }
    } else if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      routingRules = raw as Record<string, unknown>;
    } else if (raw === null) {
      routingRules = {};
    } else {
      throw new TaxonomyError("invalid_routing_rules", "routing_rules must be a JSON object");
    }
  }

  let defaultLifecycleId = existing.default_lifecycle_id;
  if (patch.default_lifecycle_id !== undefined) {
    if (patch.default_lifecycle_id === null || patch.default_lifecycle_id === "") {
      defaultLifecycleId = null;
    } else {
      const lcId = Number(patch.default_lifecycle_id);
      if (!Number.isInteger(lcId) || lcId <= 0) throw new TaxonomyError("invalid_lifecycle");
      const lc = await tdb.get<{ id: number }>(
        "SELECT id FROM lifecycles WHERE id = ? AND is_active = 1 AND applies_to = 'document'", [lcId],
      );
      if (!lc) throw new TaxonomyError("invalid_lifecycle", "no such active workflow");
      defaultLifecycleId = lcId;
    }
  }

  const defaultReviewPath = patch.default_review_path !== undefined
    ? (typeof patch.default_review_path === "string" && patch.default_review_path.trim()
        ? patch.default_review_path.trim() : null)
    : existing.default_review_path;

  const displayOrder = patch.display_order !== undefined && Number.isInteger(Number(patch.display_order))
    ? Number(patch.display_order)
    : existing.display_order;

  await tdb.run(
    `UPDATE content_taxonomy
        SET parent_id = ?, default_lifecycle_id = ?, default_review_path = ?,
            routing_rules = CAST(? AS jsonb), display_order = ?
      WHERE id = ?`,
    [parentId, defaultLifecycleId, defaultReviewPath, JSON.stringify(routingRules), displayOrder, id],
  );

  // The reparent changed this node's path and every descendant's, so recompute
  // the subtree rather than leaving stale labels behind.
  await recomputePaths(tdb, tenantId, id);

  return (await tdb.get<TaxonomyRow>(
    `SELECT ${TAXONOMY_COLUMNS} FROM content_taxonomy WHERE id = ?`, [id],
  ))!;
}

/**
 * Recompute taxonomy_path and hierarchy_level for a node and everything under
 * it. Called after a reparent.
 */
export async function recomputePaths(
  tdb: TenantDb, tenantId: number, rootId: number,
): Promise<void> {
  const ids = await descendantIds(tdb, tenantId, rootId);
  for (const id of ids) {
    const node = await tdb.get<{ type_label: string; category: string | null }>(
      "SELECT type_label, category FROM content_taxonomy WHERE id = ?", [id],
    );
    if (!node) continue;
    const chain = await ancestorChain(tdb, tenantId, id);
    const segments = [
      node.category?.trim() || UNCATEGORISED,
      ...chain.map((a) => a.type_label).reverse(),
      node.type_label,
    ];
    await tdb.run(
      "UPDATE content_taxonomy SET taxonomy_path = ?, hierarchy_level = ? WHERE id = ?",
      [segments.join(" / "), chain.length, id],
    );
  }
}

/** Document counts per type, for the admin tree. One query, not one per node. */
export async function documentCountsByType(tdb: TenantDb): Promise<Map<number, number>> {
  const rows = await tdb.all<{ document_type_id: number; n: number }>(
    `SELECT document_type_id, COUNT(*) AS n
       FROM documents
      WHERE document_type_id IS NOT NULL AND is_disabled = 0
      GROUP BY document_type_id`,
  );
  return new Map(rows.map((r) => [r.document_type_id, Number(r.n)]));
}

export async function getTaxonomyTree(
  tdb: TenantDb, opts: { activeOnly?: boolean; withCounts?: boolean } = {},
): Promise<TaxonomyCategoryNode[]> {
  const rows = await loadTaxonomyRows(tdb, opts);
  const tree = buildTaxonomyTree(rows);
  if (opts.withCounts) {
    const counts = await documentCountsByType(tdb);
    const apply = (nodes: TaxonomyNode[]): void => {
      for (const n of nodes) {
        n.document_count = counts.get(n.id) ?? 0;
        apply(n.children);
      }
    };
    for (const cat of tree) apply(cat.children);
  }
  return tree;
}
