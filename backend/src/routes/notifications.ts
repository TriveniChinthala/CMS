import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { db } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { crmFunctionsForTenant, getCrmOAuthSettings } from "../services/crmOAuth.js";

const router: IRouter = Router();

router.use(requireUser);

interface NotificationRow {
  id: number;
  type: string;
  message: string;
  doc_id: number | null;
  link_url: string | null;
  read_at: string | null;
  created_at: string;
}

const VALID_TYPES = new Set([
  "workflow",
  "download_requests",
  "document_expiry",
  "sla_breach",
  "delegation",
  "bulk_jobs",
  "binders",
  "system",
]);

// PG text-column timestamps (same pattern as authTokens / document services).
const NOW_UTC = "to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')";

// GET /api/notifications — list + unread_count.
// Optional query params (all additive; defaults keep the bell's original
// behavior of "latest 50, all types"): ?type=<VALID_TYPES> ?unread=1
// ?limit=<1..100> ?offset=<n>. Also returns `total` (count matching the
// active filters) so the full-history page can paginate/load-more.
router.get("/", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tenantId = req.session.tenantId!;
  const tdb = getTenantDb(db, tenantId);

  const type = typeof req.query.type === "string" && VALID_TYPES.has(req.query.type)
    ? req.query.type : null;
  const unreadOnly = req.query.unread === "1";
  const limitRaw = Number(req.query.limit);
  const offsetRaw = Number(req.query.offset);
  // LIMIT/OFFSET are inlined as sanitized integers — the tenantDb SQL parser
  // rejects parameterized LIMIT (PG grammar via node-sql-parser), and these
  // are clamped server-side. Same pattern as the SQLite tenantDb.
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
  const offset = Number.isInteger(offsetRaw) && offsetRaw > 0 ? Math.min(offsetRaw, 100_000) : 0;

  // Older CRM notifications stay stored, but are not shown while every CRM function is off.
  const crm = crmFunctionsForTenant(await getCrmOAuthSettings(tdb));
  const hideCrm = crm.distribution || crm.email_template ? "" : " AND type <> 'crm_email_review'";

  const where: string[] = ["user_id = ?"];
  const params: unknown[] = [userId];
  if (hideCrm) where.push("type <> 'crm_email_review'");
  if (type) { where.push("type = ?"); params.push(type); }
  if (unreadOnly) { where.push("read_at IS NULL"); }
  const whereSql = where.join(" AND ");

  const rows = await tdb.all<NotificationRow>(
    `SELECT id, type, message, doc_id, link_url, read_at, created_at
       FROM in_app_notifications
      WHERE ${whereSql}
      ORDER BY created_at DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params,
  );

  const total = await tdb.get<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM in_app_notifications WHERE ${whereSql}`,
    params,
  );

  const unread = await tdb.get<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM in_app_notifications WHERE user_id = ? AND read_at IS NULL${hideCrm}`,
    [userId],
  );

  res.json({
    notifications: rows,
    unread_count: unread?.cnt ?? 0,
    total: total?.cnt ?? 0,
  });
});

router.patch("/read-all", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tenantId = req.session.tenantId!;
  const tdb = getTenantDb(db, tenantId);
  await tdb.run(
    `UPDATE in_app_notifications
        SET read_at = ${NOW_UTC}
      WHERE user_id = ? AND read_at IS NULL`,
    [userId],
  );
  res.json({ ok: true });
});

router.patch("/:id/read", async (req: Request, res: Response) => {
  const userId = req.session.userId!;
  const tenantId = req.session.tenantId!;
  const id = Number(req.params.id);
  if (!id || isNaN(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const tdb = getTenantDb(db, tenantId);
  await tdb.run(
    `UPDATE in_app_notifications
        SET read_at = ${NOW_UTC}
      WHERE id = ? AND user_id = ? AND read_at IS NULL`,
    [id, userId],
  );
  res.json({ ok: true });
});

export default router;
