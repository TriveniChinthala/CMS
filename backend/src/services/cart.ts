/**
 * Personal document cart (migration 107) — Veeva "Using Cart" parity.
 *
 *   - Private: every query is keyed by the caller's own user id (and the
 *     tenant, via the tenantDb wrapper). There is no way to name another
 *     user's cart.
 *   - Persistent: rows survive sign-out.
 *   - Grants nothing: membership is re-checked against the document read
 *     rules on every read, and rows the owner can no longer see (access
 *     removed, or the document archived — which the read rules hide from
 *     everyone but tenant admins) are PRUNED at that moment.
 *   - Capacity: MAX_CART_ITEMS (1,000 — the bulk-action ceiling). Adding past
 *     it is refused with 409, never truncated silently.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import type { DocumentRow } from "./document.js";
import { MAX_ASYNC_BULK_DOCUMENTS, buildBulkContext, type BulkContext } from "./documentBulk.js";
import { buildVisibilityPredicate, resolveVisibility } from "./documentVisibility.js";
import { canSeeDocument } from "./bulkSelection.js";

export const MAX_CART_ITEMS = MAX_ASYNC_BULK_DOCUMENTS;
export const CART_PAGE_SIZE = 25;

export class CartFullError extends Error {
  constructor(public readonly count: number, public readonly adding: number) {
    super(
      `Your cart holds at most ${MAX_CART_ITEMS} documents. It has ${count}; adding ${adding} more would exceed that. `
      + "Remove some documents or empty the cart first.",
    );
    this.name = "CartFullError";
  }
}

export interface CartItem {
  document_id: number;
  added_at: string;
  document_number: string;
  title: string;
  content_type: string;
  object_type_id: number;
  current_stage_id: number;
  current_stage_name: string | null;
  current_stage_color: string | null;
  document_type_label: string | null;
  is_disabled: number;
  /** Newest previewable asset (image / video / PDF) — for thumbnails. */
  thumbnail_asset_id: number | null;
  thumbnail_mime_type: string | null;
  /** Newest asset of any kind — what the multi-document viewer opens. */
  preview_asset_id: number | null;
  preview_mime_type: string | null;
  preview_file_name: string | null;
}

/** Ids in the caller's cart, oldest first (no pruning — callers prune first). */
async function cartIds(tdb: TenantDb, userId: number): Promise<number[]> {
  const rows = await tdb.all<{ document_id: number }>(
    "SELECT document_id FROM cart_items WHERE user_id = ? ORDER BY added_at ASC, id ASC", [userId],
  );
  return rows.map((r) => Number(r.document_id));
}

/**
 * Drop every cart row whose document the owner can no longer read. Uses the
 * list's SQL visibility predicate (one query) and falls back to per-document
 * canRead + the external-designer rule where the predicate does not apply.
 * Returns how many rows were removed.
 */
export async function pruneCart(ctx: BulkContext): Promise<number> {
  const ids = await cartIds(ctx.tdb, ctx.userId);
  if (ids.length === 0) return 0;
  const visibility = await resolveVisibility(ctx.tdb, ctx.userId, ctx.effectiveRoleIds);
  const readable = new Set<number>();
  if (visibility.usePredicate) {
    const { sql: pred, params } = buildVisibilityPredicate(visibility, "d");
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = await ctx.tdb.all<{ id: number }>(
        `SELECT d.id FROM documents d WHERE ${pred} AND d.id IN (${chunk.map(() => "?").join(",")})`,
        [...params, ...chunk],
      );
      for (const r of rows) readable.add(Number(r.id));
    }
  } else {
    for (const id of ids) {
      const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
      if (doc && (await canSeeDocument(ctx, doc))) readable.add(id);
    }
  }
  const gone = ids.filter((id) => !readable.has(id));
  for (let i = 0; i < gone.length; i += 500) {
    const chunk = gone.slice(i, i + 500);
    await ctx.tdb.run(
      `DELETE FROM cart_items WHERE user_id = ? AND document_id IN (${chunk.map(() => "?").join(",")})`,
      [ctx.userId, ...chunk],
    );
  }
  return gone.length;
}

async function context(rawDb: Db, tenantId: number, userId: number): Promise<BulkContext> {
  return buildBulkContext(rawDb, tenantId, userId);
}

export async function cartCount(rawDb: Db, tenantId: number, userId: number): Promise<{ count: number; capacity: number; pruned: number }> {
  const ctx = await context(rawDb, tenantId, userId);
  const pruned = await pruneCart(ctx);
  const row = await ctx.tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?", [userId]);
  return { count: Number(row?.n ?? 0), capacity: MAX_CART_ITEMS, pruned };
}

/** Every document id in the (pruned) cart — for the +/− toggles in lists. */
export async function listCartIds(rawDb: Db, tenantId: number, userId: number): Promise<number[]> {
  const ctx = await context(rawDb, tenantId, userId);
  await pruneCart(ctx);
  return cartIds(ctx.tdb, userId);
}

export async function listCart(
  rawDb: Db,
  tenantId: number,
  userId: number,
  page = 1,
): Promise<{ items: CartItem[]; total: number; page: number; per_page: number; capacity: number; pruned: number }> {
  const ctx = await context(rawDb, tenantId, userId);
  const pruned = await pruneCart(ctx);
  const totalRow = await ctx.tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM cart_items WHERE user_id = ?", [userId]);
  const total = Number(totalRow?.n ?? 0);
  const p = Math.max(1, Math.floor(page) || 1);
  const offset = (p - 1) * CART_PAGE_SIZE;
  // LIMIT/OFFSET inlined as validated integers (the tenantDb parser rejects
  // parameterised LIMIT).
  const rows = await ctx.tdb.all<Omit<CartItem, "thumbnail_asset_id" | "thumbnail_mime_type" | "preview_asset_id" | "preview_mime_type" | "preview_file_name">>(
    `SELECT ci.document_id, ci.added_at, d.document_number, d.title, d.content_type, d.object_type_id,
            d.current_stage_id, st.name AS current_stage_name, st.color AS current_stage_color,
            ct.type_label AS document_type_label, d.is_disabled
       FROM cart_items ci
       JOIN documents d ON d.id = ci.document_id
       LEFT JOIN stages st ON st.id = d.current_stage_id
       LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
      WHERE ci.user_id = ?
      ORDER BY ci.added_at DESC, ci.id DESC
      LIMIT ${CART_PAGE_SIZE} OFFSET ${offset}`,
    [userId],
  );

  const ids = rows.map((r) => Number(r.document_id));
  const thumb = new Map<number, { id: number; mime: string }>();
  const preview = new Map<number, { id: number; mime: string; name: string }>();
  if (ids.length > 0) {
    // Latest version within each asset family — the same pick the documents
    // list uses for its thumbnails.
    const assets = await ctx.tdb.all<{ document_id: number; id: number; mime_type: string; file_name: string }>(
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
      preview.set(a.document_id, { id: a.id, mime: a.mime_type, name: a.file_name });
      const r = rank(a.mime_type);
      if (r === 0) continue;
      const cur = thumb.get(a.document_id);
      if (cur && rank(cur.mime) > r) continue;
      thumb.set(a.document_id, { id: a.id, mime: a.mime_type });
    }
  }
  const items: CartItem[] = rows.map((r) => ({
    ...r,
    document_id: Number(r.document_id),
    thumbnail_asset_id: thumb.get(Number(r.document_id))?.id ?? null,
    thumbnail_mime_type: thumb.get(Number(r.document_id))?.mime ?? null,
    preview_asset_id: preview.get(Number(r.document_id))?.id ?? null,
    preview_mime_type: preview.get(Number(r.document_id))?.mime ?? null,
    preview_file_name: preview.get(Number(r.document_id))?.name ?? null,
  }));
  return { items, total, page: p, per_page: CART_PAGE_SIZE, capacity: MAX_CART_ITEMS, pruned };
}

export interface AddToCartResult {
  added: number;
  already_present: number;
  /** Ids the caller cannot read (or that do not exist) — never added. */
  skipped: number;
  count: number;
  capacity: number;
}

/**
 * Add documents (idempotent). Only documents the caller can read are added;
 * the rest are counted as skipped. Refuses the WHOLE request with
 * CartFullError when the new total would exceed MAX_CART_ITEMS.
 */
export async function addToCart(
  rawDb: Db,
  tenantId: number,
  userId: number,
  documentIds: number[],
  actor: { ipAddress?: string | null; userAgent?: string | null } = {},
): Promise<AddToCartResult> {
  const ctx = await context(rawDb, tenantId, userId);
  await pruneCart(ctx);
  const present = new Set(await cartIds(ctx.tdb, userId));
  const wanted = Array.from(new Set(documentIds.filter((n) => Number.isInteger(n) && n > 0)));

  const toAdd: number[] = [];
  let alreadyPresent = 0;
  let skipped = 0;
  for (const id of wanted) {
    if (present.has(id)) { alreadyPresent += 1; continue; }
    const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
    if (!doc || !(await canSeeDocument(ctx, doc))) { skipped += 1; continue; }
    toAdd.push(id);
  }
  if (present.size + toAdd.length > MAX_CART_ITEMS) throw new CartFullError(present.size, toAdd.length);

  for (const id of toAdd) {
    await ctx.tdb.run(
      "INSERT INTO cart_items (user_id, document_id) VALUES (?, ?) ON CONFLICT (user_id, document_id) DO NOTHING",
      [userId, id],
    );
  }
  if (toAdd.length > 0) {
    void writeAudit(rawDb, {
      actorId: userId,
      actorType: "user",
      action: "document.cart.add",
      tenantId,
      module: "documents",
      targetType: "cart",
      targetId: userId,
      after: { document_ids: toAdd.slice(0, 50), added: toAdd.length },
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
      source: "api",
    });
  }
  return {
    added: toAdd.length,
    already_present: alreadyPresent,
    skipped,
    count: present.size + toAdd.length,
    capacity: MAX_CART_ITEMS,
  };
}

export async function removeFromCart(rawDb: Db, tenantId: number, userId: number, documentId: number): Promise<number> {
  const tdb = getTenantDb(rawDb, tenantId);
  const res = await tdb.run("DELETE FROM cart_items WHERE user_id = ? AND document_id = ?", [userId, documentId]);
  return res.changes;
}

export async function emptyCart(rawDb: Db, tenantId: number, userId: number): Promise<number> {
  const tdb = getTenantDb(rawDb, tenantId);
  const res = await tdb.run("DELETE FROM cart_items WHERE user_id = ?", [userId]);
  return res.changes;
}

