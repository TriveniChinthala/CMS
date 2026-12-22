/**
 * /api/cart — the caller's own document cart (migration 107).
 *
 * Every route is scoped to req.session.userId: there is no parameter that
 * names a user, so one user can never read or change another's cart. Literal
 * paths (/count, /ids) are declared BEFORE /:documentId.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { parseDocumentIds } from "../services/documentBulk.js";
import {
  CartFullError,
  MAX_CART_ITEMS,
  addToCart,
  cartCount,
  emptyCart,
  listCart,
  listCartIds,
  removeFromCart,
} from "../services/cart.js";

const router: IRouter = Router();
router.use(requireUser);

// GET /api/cart/count — the nav badge. Prunes first, so it never counts a
// document the caller can no longer see.
router.get("/count", async (req: Request, res: Response) => {
  res.json(await cartCount(rawDb, req.tenantId!, req.session.userId!));
});

// GET /api/cart/ids — every id in the cart, for the +/− toggles in lists.
router.get("/ids", async (req: Request, res: Response) => {
  const ids = await listCartIds(rawDb, req.tenantId!, req.session.userId!);
  res.json({ ids, count: ids.length, capacity: MAX_CART_ITEMS });
});

// GET /api/cart?page=N — 25 per page, newest first.
router.get("/", async (req: Request, res: Response) => {
  const page = Number(req.query.page) || 1;
  res.json(await listCart(rawDb, req.tenantId!, req.session.userId!, page));
});

// POST /api/cart { document_ids: [...] } — idempotent add; 409 when full.
router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const ids = parseDocumentIds(body.document_ids ?? (body.document_id !== undefined ? [body.document_id] : []));
  if (ids.length === 0) { res.status(400).json({ error: "document_ids is required" }); return; }
  if (ids.length > MAX_CART_ITEMS) {
    res.status(400).json({ error: "too_many_documents", message: `Add at most ${MAX_CART_ITEMS} documents at a time.` });
    return;
  }
  try {
    const result = await addToCart(rawDb, req.tenantId!, req.session.userId!, ids, {
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    });
    res.json(result);
  } catch (e) {
    if (e instanceof CartFullError) {
      res.status(409).json({
        error: "cart_full", message: e.message, capacity: MAX_CART_ITEMS, count: e.count, adding: e.adding,
      });
      return;
    }
    throw e;
  }
});

// DELETE /api/cart — empty the cart.
router.delete("/", async (req: Request, res: Response) => {
  const removed = await emptyCart(rawDb, req.tenantId!, req.session.userId!);
  res.json({ removed, count: 0 });
});

// DELETE /api/cart/:documentId — remove one document (idempotent).
router.delete("/:documentId", async (req: Request, res: Response) => {
  const documentId = Number(req.params.documentId);
  if (!Number.isInteger(documentId) || documentId <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const removed = await removeFromCart(rawDb, req.tenantId!, req.session.userId!, documentId);
  res.json({ removed });
});

export default router;
