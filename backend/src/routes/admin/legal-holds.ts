import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import { writeAudit } from "../../services/audit.js";
import { verifySessionPassword } from "../../services/passwordVerification.js";
import {
  listLegalHolds,
  getLegalHold,
  createLegalHold,
  addHoldItems,
  cascadeHoldToRelated,
  type HoldCascadeResult,
  removeHoldItemByRowId,
  removeHoldItemsByTarget,
  parseHoldRemovalReason,
  type RemovedHoldItem,
  listHoldItems,
  releaseLegalHold,
  type HoldableItemType,
} from "../../services/dam/legal-hold.js";

const router: IRouter = Router();
router.use(requireTenantAdmin);

function idOf(req: Request, key = "id"): number | null {
  const id = Number(req.params[key]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * M6: taking anything OUT of a legal hold needs a reason and the caller's
 * password, exactly like locking/unlocking a binder (document-binders.ts
 * reauthenticate): reason first (400 reason_required / reason_too_long), then
 * the shared rate-limited verifySessionPassword (400 password_required,
 * 401 invalid_credentials, 429 rate_limited — 5 attempts/min/session). An
 * SSO-only account has an unusable random password, so it cannot remove items
 * until an admin sets it a password — the same as for e-signatures and binder
 * locks. The password is never logged or stored. Used by the admin routes
 * below and by POST /api/documents/bulk/legal-hold (mode "remove").
 */
export async function verifyHoldRemoval(
  req: Request,
  res: Response,
  holdId: number,
): Promise<{ reason: string } | null> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const parsed = parseHoldRemovalReason(body.reason);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error, message: parsed.message }); return null; }
  const outcome = await verifySessionPassword(
    rawDb, req.session.id, req.session.userId!, req.tenantId!,
    typeof body.password === "string" ? body.password : "",
  );
  if (!outcome.ok) {
    await writeAudit(rawDb, {
      actorId: req.session.userId ?? null,
      actorType: "user",
      action: "legal_hold.reauth_failed",
      module: "compliance",
      targetType: "legal_hold",
      targetId: holdId,
      tenantId: req.tenantId ?? null,
      result: "failed",
      errorMessage: outcome.error,
      source: "api",
    }).catch(() => undefined);
    const message = outcome.status === 429
      ? "Too many password attempts. Wait a minute and try again."
      : outcome.status === 400 ? "Enter your password to confirm." : "Password verification failed.";
    res.status(outcome.status).json({ error: outcome.error, message });
    return null;
  }
  return { reason: parsed.reason };
}

/** One legal_hold.remove_item audit row per document leaving the hold. */
async function auditRemoval(req: Request, holdId: number, removed: RemovedHoldItem[], reason: string): Promise<void> {
  for (const item of removed) {
    const rows = [
      ...(item.removed ? [{ item_type: item.itemType, item_id: item.itemId, cascade_released: item.cascadeReleased }] : []),
      ...item.cascadeReleased.map((id) => ({ item_type: "document", item_id: id, released_with: item.itemId })),
    ];
    for (const before of rows) {
      await writeAudit(rawDb, {
        actorId: req.session.userId ?? null,
        actorType: "user",
        action: "legal_hold.remove_item",
        module: "compliance",
        targetType: "legal_hold",
        targetId: holdId,
        tenantId: req.tenantId ?? null,
        before,
        reason,
        after: { reason },
        source: "api",
      }).catch(() => undefined);
    }
  }
}

router.get("/", async (req: Request, res: Response) => {
  res.json({ holds: await listLegalHolds(rawDb, req.tenantId!) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!name || !reason) { res.status(400).json({ error: "name and reason are required" }); return; }
  const id = await createLegalHold(rawDb, req.tenantId!, {
    name,
    description: typeof body.description === "string" ? body.description : null,
    reason,
    placedBy: req.session.userId!,
  });
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "legal_hold.create",
    module: "compliance",
    targetType: "legal_hold",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { name, reason },
    source: "api",
  });
  res.status(201).json({ hold: await getLegalHold(rawDb, req.tenantId!, id) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const hold = await getLegalHold(rawDb, req.tenantId!, id);
  if (!hold) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ hold, items: await listHoldItems(rawDb, req.tenantId!, id) });
});

router.post("/:id/items", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const hold = await getLegalHold(rawDb, req.tenantId!, id);
  if (!hold) { res.status(404).json({ error: "not_found" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(body.items)
    ? body.items
    : [{ item_type: body.item_type, item_id: body.item_id }];
  const items = raw
    .map((entry) => entry as { item_type?: unknown; item_id?: unknown })
    .filter((entry) => entry.item_type === "asset" || entry.item_type === "document")
    .map((entry) => ({ itemType: entry.item_type as HoldableItemType, itemId: Number(entry.item_id) }))
    .filter((entry) => Number.isInteger(entry.itemId) && entry.itemId > 0);
  if (items.length === 0) {
    res.status(400).json({ error: "item_type ('asset' | 'document') and item_id are required" });
    return;
  }
  const added = await addHoldItems(rawDb, req.tenantId!, id, items);

  // F18 — a hold on a document also covers its translations, its derivatives and
  // the other documents built from the same approved modules. See
  // cascadeHoldToRelated for why, and for why it is one level rather than
  // transitive. Opt out with ?cascade=0 when the legal team genuinely means one
  // document only.
  const cascadeRequested = req.query.cascade !== "0" && req.query.cascade !== "false";
  const cascades: Record<number, HoldCascadeResult> = {};
  let cascadeTotal = 0;
  if (cascadeRequested) {
    for (const item of items) {
      if (item.itemType !== "document") continue;
      const outcome = await cascadeHoldToRelated(rawDb, req.tenantId!, id, item.itemId);
      cascades[item.itemId] = outcome;
      cascadeTotal += outcome.total_added;
    }
  }

  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "legal_hold.add_items",
    module: "compliance",
    targetType: "legal_hold",
    targetId: id,
    tenantId: req.tenantId ?? null,
    // The cascade is audited in full: a document frozen by cascade rather than
    // by an explicit choice still needs a record of WHY it is frozen.
    after: { added, items, cascade_added: cascadeTotal, cascade: cascades },
    source: "api",
  });
  res.status(201).json({
    added,
    cascade_added: cascadeTotal,
    cascade: cascades,
    items: await listHoldItems(rawDb, req.tenantId!, id),
  });
});

// POST /:id/items/bulk-remove { items: [{ item_type, item_id }], reason, password }
// — remove many items from a hold in one call, auditing each removal
// individually (a record leaving preservation always needs its own trail
// entry). Documents the removed ones cascaded onto the hold are released too.
router.post("/:id/items/bulk-remove", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const hold = await getLegalHold(rawDb, req.tenantId!, id);
  if (!hold) { res.status(404).json({ error: "not_found" }); return; }
  const raw = Array.isArray((req.body ?? {}).items) ? (req.body.items as unknown[]) : [];
  const items = raw
    .map((entry) => entry as { item_type?: unknown; item_id?: unknown })
    .filter((entry) => entry.item_type === "asset" || entry.item_type === "document")
    .map((entry) => ({ itemType: entry.item_type as HoldableItemType, itemId: Number(entry.item_id) }))
    .filter((entry) => Number.isInteger(entry.itemId) && entry.itemId > 0);
  if (items.length === 0) {
    res.status(400).json({ error: "items [{ item_type: 'asset' | 'document', item_id }] are required" });
    return;
  }
  const auth = await verifyHoldRemoval(req, res, id);
  if (!auth) return;
  const out = await removeHoldItemsByTarget(rawDb, req.tenantId!, id, items);
  await auditRemoval(req, id, out, auth.reason);
  const removed = out.filter((o) => o.removed).length;
  const cascadeReleased = [...new Set(out.flatMap((o) => o.cascadeReleased))];
  res.json({
    removed,
    not_in_hold: items.length - removed,
    cascade_released: cascadeReleased.length,
    cascade_released_document_ids: cascadeReleased,
    items: await listHoldItems(rawDb, req.tenantId!, id),
  });
});

// DELETE /:id/items/:itemId { reason, password } — remove one item (and the
// documents it cascaded onto the hold). Answers 200 with the cascade count.
router.delete("/:id/items/:itemId", async (req: Request, res: Response) => {
  const id = idOf(req);
  const itemId = idOf(req, "itemId");
  if (!id || !itemId) { res.status(400).json({ error: "invalid_id" }); return; }
  const exists = await rawDb.get<{ id: number }>(
    "SELECT id FROM legal_hold_items WHERE tenant_id = ? AND legal_hold_id = ? AND id = ?", [req.tenantId!, id, itemId],
  );
  if (!exists) { res.status(404).json({ error: "not_found" }); return; }
  // M6: same reason + re-authentication as the bulk removals.
  const auth = await verifyHoldRemoval(req, res, id);
  if (!auth) return;
  const out = await removeHoldItemByRowId(rawDb, req.tenantId!, id, itemId);
  if (!out || !out.removed) { res.status(404).json({ error: "not_found" }); return; }
  // Audited like the bulk removal: a record leaving preservation needs a trail.
  await auditRemoval(req, id, [out], auth.reason);
  res.json({ removed: 1, cascade_released: out.cascadeReleased.length, cascade_released_document_ids: out.cascadeReleased });
});

router.post("/:id/release", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const notes = typeof (req.body ?? {}).release_notes === "string" ? req.body.release_notes : null;
  const changes = await releaseLegalHold(rawDb, req.tenantId!, id, req.session.userId!, notes);
  if (changes === 0) { res.status(404).json({ error: "not_found_or_already_released" }); return; }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "legal_hold.release",
    module: "compliance",
    targetType: "legal_hold",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { release_notes: notes },
    source: "api",
  });
  res.json({ hold: await getLegalHold(rawDb, req.tenantId!, id) });
});

export default router;
