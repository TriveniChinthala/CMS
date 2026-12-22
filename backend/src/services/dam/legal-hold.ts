import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

export type HoldableItemType = "asset" | "document";

export interface LegalHoldRow {
  id: number;
  tenant_id: number;
  name: string;
  description: string | null;
  reason: string;
  status: string;
  placed_by: number;
  placed_at: string;
  released_by: number | null;
  released_at: string | null;
  release_notes: string | null;
  item_count?: number;
  placed_by_name?: string | null;
}

export interface LegalHoldItemRow {
  id: number;
  legal_hold_id: number;
  item_type: string;
  item_id: number;
  placed_at: string;
  label?: string | null;
}

/**
 * True when the item is covered by an ACTIVE hold. Every delete/archive path —
 * DAM and pre-existing — calls this before destroying or hiding anything.
 * Never throws: a lookup failure fails CLOSED (treated as held) so a database
 * hiccup can never be the reason a preserved record gets deleted.
 */
export async function isUnderLegalHold(
  db: Db,
  tenantId: number,
  itemType: HoldableItemType,
  itemId: number,
): Promise<boolean> {
  try {
    const row = await db.get<{ one: number }>(
      `SELECT 1 AS one
         FROM legal_hold_items lhi
         JOIN legal_holds lh ON lh.id = lhi.legal_hold_id AND lh.tenant_id = lhi.tenant_id
        WHERE lhi.tenant_id = ? AND lhi.item_type = ? AND lhi.item_id = ? AND lh.status = 'active'
        LIMIT 1`,
      [tenantId, itemType, itemId],
    );
    return row != null;
  } catch (err) {
    logger.error(
      { tenantId, itemType, itemId, err: (err as Error).message },
      "dam: legal hold check failed — failing closed",
    );
    return true;
  }
}

/**
 * The single active hold to quote when refusing a write (most recent wins).
 * Companion to isUnderLegalHold for call sites that need to NAME the hold in
 * the error the user sees, not just know that one exists.
 *
 * Fails CLOSED exactly like isUnderLegalHold: if the lookup throws we still
 * report a hold, using a placeholder label, rather than letting a database
 * hiccup wave a frozen document through.
 */
export async function activeHoldForItem(
  db: Db,
  tenantId: number,
  itemType: HoldableItemType,
  itemId: number,
): Promise<LegalHoldRow | null> {
  try {
    const rows = await holdsForItem(db, tenantId, itemType, itemId);
    return rows[0] ?? null;
  } catch (err) {
    logger.error(
      { tenantId, itemType, itemId, err: (err as Error).message },
      "dam: legal hold lookup failed — failing closed",
    );
    return {
      id: 0, tenant_id: tenantId, name: "(unavailable)", description: null,
      reason: "legal hold status could not be verified",
      status: "active", placed_by: 0, placed_at: "",
      released_by: null, released_at: null, release_notes: null,
    };
  }
}

/** The message every legal-hold refusal uses, so they all read identically. */
export function legalHoldMessage(hold: Pick<LegalHoldRow, "name" | "reason">): string {
  return (
    `Document is under legal hold "${hold.name}" (Reason: ${hold.reason}). ` +
    "No workflow transitions are permitted until the hold is released. " +
    "Contact your compliance officer."
  );
}

/** Holds currently covering an item, for the banner on its detail page. */
export async function holdsForItem(
  db: Db,
  tenantId: number,
  itemType: HoldableItemType,
  itemId: number,
): Promise<LegalHoldRow[]> {
  return db.all<LegalHoldRow>(
    `SELECT lh.*
       FROM legal_hold_items lhi
       JOIN legal_holds lh ON lh.id = lhi.legal_hold_id AND lh.tenant_id = lhi.tenant_id
      WHERE lhi.tenant_id = ? AND lhi.item_type = ? AND lhi.item_id = ? AND lh.status = 'active'
      ORDER BY lh.placed_at DESC`,
    [tenantId, itemType, itemId],
  );
}

export async function listLegalHolds(db: Db, tenantId: number): Promise<LegalHoldRow[]> {
  return db.all<LegalHoldRow>(
    `SELECT lh.*, u.name AS placed_by_name,
            (SELECT COUNT(*) FROM legal_hold_items i WHERE i.legal_hold_id = lh.id) AS item_count
       FROM legal_holds lh
       LEFT JOIN users u ON u.id = lh.placed_by AND u.tenant_id = lh.tenant_id
      WHERE lh.tenant_id = ?
      ORDER BY lh.status = 'active' DESC, lh.placed_at DESC`,
    [tenantId],
  );
}

export async function getLegalHold(
  db: Db,
  tenantId: number,
  id: number,
): Promise<LegalHoldRow | undefined> {
  return db.get<LegalHoldRow>("SELECT * FROM legal_holds WHERE tenant_id = ? AND id = ?", [
    tenantId,
    id,
  ]);
}

export async function createLegalHold(
  db: Db,
  tenantId: number,
  input: { name: string; description?: string | null; reason: string; placedBy: number },
): Promise<number> {
  const res = await db.run(
    "INSERT INTO legal_holds (tenant_id, name, description, reason, placed_by) VALUES (?, ?, ?, ?, ?)",
    [tenantId, input.name, input.description ?? null, input.reason, input.placedBy],
  );
  return Number(res.lastInsertRowid);
}

export async function addHoldItems(
  db: Db,
  tenantId: number,
  holdId: number,
  items: Array<{ itemType: HoldableItemType; itemId: number }>,
  opts: { cascadedFrom?: number } = {},
): Promise<number> {
  // M6: record WHY each item is held. A named item is added_directly; a
  // cascaded one is not, and gets a legal_hold_item_cascades row naming the
  // document whose cascade reached it, so removing that document can release
  // it again (releaseHoldItem).
  const cascadedFrom = opts.cascadedFrom ?? null;
  let added = 0;
  for (const item of items) {
    const existing = await db.get<{ id: number; added_directly: boolean }>(
      "SELECT id, added_directly FROM legal_hold_items WHERE tenant_id = ? AND legal_hold_id = ? AND item_type = ? AND item_id = ?",
      [tenantId, holdId, item.itemType, item.itemId],
    );
    if (existing) {
      // Naming an item that was only cascaded makes it directly held.
      if (cascadedFrom === null && !existing.added_directly) {
        await db.run("UPDATE legal_hold_items SET added_directly = true WHERE tenant_id = ? AND id = ?", [tenantId, existing.id]);
      }
    } else {
      await db.run(
        "INSERT INTO legal_hold_items (tenant_id, legal_hold_id, item_type, item_id, added_directly) VALUES (?, ?, ?, ?, ?)",
        [tenantId, holdId, item.itemType, item.itemId, cascadedFrom === null],
      );
      added++;
    }
    if (cascadedFrom !== null && item.itemType === "document") {
      await db.run(
        `INSERT INTO legal_hold_item_cascades (tenant_id, legal_hold_id, document_id, cascaded_from_document_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (legal_hold_id, document_id, cascaded_from_document_id) DO NOTHING`,
        [tenantId, holdId, item.itemId, cascadedFrom],
      );
    }
  }
  return added;
}

// ---------------------------------------------------------------------------
// Cascade (F18)
// ---------------------------------------------------------------------------

/**
 * WHY A HOLD HAS TO CASCADE
 * -------------------------
 * A legal hold preserves the record of a piece of promotional material. In this
 * system one piece of material is not one row: the English original, its
 * Vietnamese translation, the child document a restart created, and the modules
 * of approved copy shared with three other pieces are all separate documents. A
 * hold placed on one of them, in a discovery dispute, preserved a fragment of
 * the thing it was meant to preserve — and the other fragments stayed deletable
 * and transitionable.
 *
 * THREE RELATIONSHIPS, ALL READ FROM REAL COLUMNS
 * -----------------------------------------------
 *   translations — document_translations.source_document_id /
 *                  translated_document_id (both directions: holding a
 *                  translation preserves its source too, because the source is
 *                  the document the translation is evidence ABOUT)
 *   derivatives  — documents.parent_document_id, in both directions for the same
 *                  reason
 *   shared copy  — document_modules.document_id / text_asset_id: other documents
 *                  assembled from the same approved module
 *
 * ONE LEVEL, NOT TRANSITIVE. The cascade covers a document's immediate
 * relations, not the relations of its relations. A transitive walk through
 * shared modules would pull in most of a tenant's library — a single widely
 * reused ISI module would connect nearly everything — which is not preservation,
 * it is a freeze on the whole business. Wider scope is the legal team's decision
 * to make explicitly by adding more items, and the counts returned here tell
 * them what was reached.
 */
export interface HoldCascadeResult {
  translations: number;
  derivatives: number;
  shared_modules: number;
  total_added: number;
  /** Document ids reached, for the audit row. */
  document_ids: number[];
}

export async function findCascadeTargets(
  db: Db,
  tenantId: number,
  documentId: number,
): Promise<{ translations: number[]; derivatives: number[]; sharedModules: number[] }> {
  // Column names verified against the live schema before this was written:
  // document_translations really does use source_document_id /
  // translated_document_id, and document_modules really does use document_id /
  // text_asset_id (NOT module_id).
  const translations = await db.all<{ id: number }>(
    `SELECT translated_document_id AS id
       FROM document_translations
      WHERE tenant_id = ? AND source_document_id = ? AND translated_document_id IS NOT NULL
      UNION
     SELECT source_document_id AS id
       FROM document_translations
      WHERE tenant_id = ? AND translated_document_id = ?`,
    [tenantId, documentId, tenantId, documentId],
  );

  const derivatives = await db.all<{ id: number }>(
    `SELECT id FROM documents WHERE tenant_id = ? AND parent_document_id = ?
      UNION
     SELECT parent_document_id AS id
       FROM documents
      WHERE tenant_id = ? AND id = ? AND parent_document_id IS NOT NULL`,
    [tenantId, documentId, tenantId, documentId],
  );

  const sharedModules = await db.all<{ id: number }>(
    `SELECT DISTINCT other.document_id AS id
       FROM document_modules mine
       JOIN document_modules other
         ON other.text_asset_id = mine.text_asset_id
        AND other.tenant_id = mine.tenant_id
        AND other.document_id <> mine.document_id
      WHERE mine.tenant_id = ? AND mine.document_id = ?`,
    [tenantId, documentId],
  );

  const exclude = (rows: { id: number }[]) =>
    [...new Set(rows.map((r) => Number(r.id)))].filter((id) => Number.isInteger(id) && id !== documentId);

  return {
    translations: exclude(translations),
    derivatives: exclude(derivatives),
    sharedModules: exclude(sharedModules),
  };
}

/**
 * Add every document related to `documentId` to the hold.
 *
 * Never throws: a cascade failure must not stop the hold on the document the
 * legal team actually named. The partial result is returned and the failure is
 * logged, so a caller can see that the cascade did not complete — which is the
 * opposite trade-off from isUnderLegalHold's fail-closed, because here the
 * safe direction is "the named document is definitely held" rather than
 * "nothing happened".
 */
export async function cascadeHoldToRelated(
  db: Db,
  tenantId: number,
  holdId: number,
  documentId: number,
): Promise<HoldCascadeResult> {
  const result: HoldCascadeResult = {
    translations: 0, derivatives: 0, shared_modules: 0, total_added: 0, document_ids: [],
  };
  try {
    const targets = await findCascadeTargets(db, tenantId, documentId);

    // Categories are counted in priority order and a document reached by two
    // routes is counted once, under the first — so the counts sum to
    // total_added rather than double-reporting.
    const seen = new Set<number>();
    const addGroup = async (ids: number[]): Promise<number> => {
      const fresh = ids.filter((id) => !seen.has(id));
      for (const id of fresh) seen.add(id);
      if (fresh.length === 0) return 0;
      return addHoldItems(
        db, tenantId, holdId,
        fresh.map((id) => ({ itemType: "document" as const, itemId: id })),
        { cascadedFrom: documentId },
      );
    };

    result.translations = await addGroup(targets.translations);
    result.derivatives = await addGroup(targets.derivatives);
    result.shared_modules = await addGroup(targets.sharedModules);
    result.document_ids = [...seen];
    result.total_added = result.translations + result.derivatives + result.shared_modules;

    if (result.total_added > 0) {
      logger.info(
        {
          tenantId, holdId, documentId,
          translations: result.translations,
          derivatives: result.derivatives,
          sharedModules: result.shared_modules,
        },
        "legal hold: cascaded to related documents",
      );
    }
  } catch (err) {
    logger.error(
      { tenantId, holdId, documentId, err: (err as Error).message },
      "legal hold: cascade failed — the named document IS held, related documents may not be",
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Removal (M6) — the mirror image of the cascade above
// ---------------------------------------------------------------------------

/** Longest removal reason accepted (it is copied into every audit row). */
export const HOLD_REMOVAL_REASON_MAX = 1000;

/**
 * Validate the mandatory reason for taking items OUT of a hold. Returns the
 * trimmed reason, or an error code + message for a 400.
 */
export function parseHoldRemovalReason(
  raw: unknown,
): { ok: true; reason: string } | { ok: false; error: string; message: string } {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (!reason) {
    return { ok: false, error: "reason_required", message: "A reason is required to remove documents from a legal hold." };
  }
  if (reason.length > HOLD_REMOVAL_REASON_MAX) {
    return { ok: false, error: "reason_too_long", message: `The reason can be at most ${HOLD_REMOVAL_REASON_MAX} characters.` };
  }
  return { ok: true, reason };
}

export interface HoldRemovalResult {
  /** Whether the named item itself was on the hold (and is now off it). */
  removed: boolean;
  /**
   * Documents that were on the hold ONLY because this document's cascade put
   * them there, and are now released with it.
   */
  cascade_released: number[];
}

/**
 * Take one item off a hold, and with it the documents its cascade added —
 * unless they are still held for another reason: named directly
 * (added_directly), or cascaded from another document still on this hold.
 * Rows from before migration 121 are added_directly and so never released
 * here.
 *
 * Order is chosen so a failure part-way leaves documents HELD rather than
 * released: the cascade links are dropped last, so retrying the removal finds
 * them again.
 */
export async function releaseHoldItem(
  db: Db,
  tenantId: number,
  holdId: number,
  item: { itemType: HoldableItemType; itemId: number },
): Promise<HoldRemovalResult> {
  const res = await db.run(
    "DELETE FROM legal_hold_items WHERE tenant_id = ? AND legal_hold_id = ? AND item_type = ? AND item_id = ?",
    [tenantId, holdId, item.itemType, item.itemId],
  );
  const result: HoldRemovalResult = { removed: res.changes > 0, cascade_released: [] };
  if (item.itemType !== "document") return result;

  const children = await db.all<{ document_id: number }>(
    `SELECT DISTINCT document_id FROM legal_hold_item_cascades
      WHERE tenant_id = ? AND legal_hold_id = ? AND cascaded_from_document_id = ?`,
    [tenantId, holdId, item.itemId],
  );
  for (const { document_id: childId } of children) {
    const stillHeld = await db.get<{ one: number }>(
      `SELECT 1 AS one FROM legal_hold_items
        WHERE tenant_id = ? AND legal_hold_id = ? AND item_type = 'document' AND item_id = ? AND added_directly
       UNION ALL
       SELECT 1 AS one
         FROM legal_hold_item_cascades c
         JOIN legal_hold_items src
           ON src.tenant_id = c.tenant_id AND src.legal_hold_id = c.legal_hold_id
          AND src.item_type = 'document' AND src.item_id = c.cascaded_from_document_id
        WHERE c.tenant_id = ? AND c.legal_hold_id = ? AND c.document_id = ?
          AND c.cascaded_from_document_id <> ?
       LIMIT 1`,
      [tenantId, holdId, childId, tenantId, holdId, childId, item.itemId],
    );
    if (stillHeld) continue;
    const gone = await db.run(
      "DELETE FROM legal_hold_items WHERE tenant_id = ? AND legal_hold_id = ? AND item_type = 'document' AND item_id = ?",
      [tenantId, holdId, childId],
    );
    await db.run(
      "DELETE FROM legal_hold_item_cascades WHERE tenant_id = ? AND legal_hold_id = ? AND document_id = ?",
      [tenantId, holdId, childId],
    );
    if (gone.changes > 0) result.cascade_released.push(Number(childId));
  }
  // The links that pointed at, or came from, the removed document.
  await db.run(
    `DELETE FROM legal_hold_item_cascades
      WHERE tenant_id = ? AND legal_hold_id = ? AND (cascaded_from_document_id = ? OR document_id = ?)`,
    [tenantId, holdId, item.itemId, item.itemId],
  );
  return result;
}

export interface RemovedHoldItem {
  itemType: HoldableItemType;
  itemId: number;
  /** False when only stale cascade links were cleaned up (item already off). */
  removed: boolean;
  cascadeReleased: number[];
}

/**
 * Remove items from a hold by what they are (type + id) rather than by row id —
 * the bulk "Remove from hold" path. Returns the (type, id) pairs actually
 * removed, each with the documents released along with it, so the caller can
 * audit each one.
 */
export async function removeHoldItemsByTarget(
  db: Db,
  tenantId: number,
  holdId: number,
  items: Array<{ itemType: HoldableItemType; itemId: number }>,
): Promise<RemovedHoldItem[]> {
  const removed: RemovedHoldItem[] = [];
  for (const item of items) {
    const out = await releaseHoldItem(db, tenantId, holdId, item);
    if (out.removed || out.cascade_released.length > 0) {
      removed.push({ ...item, removed: out.removed, cascadeReleased: out.cascade_released });
    }
  }
  return removed;
}

/**
 * Remove one hold item by its row id (the admin screen's per-row remove),
 * releasing its cascade exactly like removeHoldItemsByTarget. Null when the
 * row is not on this hold.
 */
export async function removeHoldItemByRowId(
  db: Db,
  tenantId: number,
  holdId: number,
  itemRowId: number,
): Promise<RemovedHoldItem | null> {
  const row = await db.get<{ item_type: HoldableItemType; item_id: number }>(
    "SELECT item_type, item_id FROM legal_hold_items WHERE tenant_id = ? AND legal_hold_id = ? AND id = ?",
    [tenantId, holdId, itemRowId],
  );
  if (!row) return null;
  const item = { itemType: row.item_type, itemId: Number(row.item_id) };
  const out = await releaseHoldItem(db, tenantId, holdId, item);
  return { ...item, removed: out.removed, cascadeReleased: out.cascade_released };
}

/** Kept for callers that only need the count; releases the cascade too. */
export async function removeHoldItem(
  db: Db,
  tenantId: number,
  holdId: number,
  itemRowId: number,
): Promise<number> {
  const out = await removeHoldItemByRowId(db, tenantId, holdId, itemRowId);
  return out?.removed ? 1 : 0;
}

export async function listHoldItems(
  db: Db,
  tenantId: number,
  holdId: number,
): Promise<LegalHoldItemRow[]> {
  return db.all<LegalHoldItemRow>(
    `SELECT i.*,
            CASE i.item_type
              WHEN 'asset' THEN (SELECT a.file_name FROM assets a WHERE a.id = i.item_id AND a.tenant_id = i.tenant_id)
              WHEN 'document' THEN (SELECT d.document_number FROM documents d WHERE d.id = i.item_id AND d.tenant_id = i.tenant_id)
              ELSE NULL
            END AS label
       FROM legal_hold_items i
      WHERE i.tenant_id = ? AND i.legal_hold_id = ?
      ORDER BY i.item_type, i.item_id`,
    [tenantId, holdId],
  );
}

export async function releaseLegalHold(
  db: Db,
  tenantId: number,
  holdId: number,
  releasedBy: number,
  notes?: string | null,
): Promise<number> {
  const res = await db.run(
    `UPDATE legal_holds
        SET status = 'released', released_by = ?, released_at = NOW(), release_notes = ?
      WHERE tenant_id = ? AND id = ? AND status = 'active'`,
    [releasedBy, notes ?? null, tenantId, holdId],
  );
  return res.changes;
}
