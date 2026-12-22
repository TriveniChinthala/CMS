import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import {
  getSummary,
  getByType,
  getByStatus,
  getMostUsed,
  getLeastUsed,
  getUploadTrend,
  getStorageTrend,
  getStorageByBrand,
  getStorageByDepartment,
} from "../../services/dam/analytics.js";
import { listExpiring, type ExpiringKind } from "../../services/dam/rights-manager.js";
import { listPendingApproval } from "../../services/dam/packshot-service.js";

const router: IRouter = Router();

router.get("/analytics/summary", async (req: Request, res: Response) => {
  res.json(await getSummary(rawDb, req.tenantId!));
});

router.get("/analytics/by-type", async (req: Request, res: Response) => {
  res.json({
    by_type: await getByType(rawDb, req.tenantId!),
    by_status: await getByStatus(rawDb, req.tenantId!),
  });
});

router.get("/analytics/expiring", async (req: Request, res: Response) => {
  const days = Number(req.query.days);
  const kindRaw = typeof req.query.type === "string" ? req.query.type : "all";
  const kind: ExpiringKind | "all" =
    kindRaw === "asset" || kindRaw === "rights" || kindRaw === "model" || kindRaw === "consent"
      ? kindRaw
      : "all";
  res.json({
    expiring: await listExpiring(rawDb, req.tenantId!, Number.isFinite(days) ? days : 90, kind),
  });
});

router.get("/analytics/most-used", async (req: Request, res: Response) => {
  const limit = Number(req.query.limit);
  res.json({ assets: await getMostUsed(rawDb, req.tenantId!, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10) });
});

router.get("/analytics/least-used", async (req: Request, res: Response) => {
  const limit = Number(req.query.limit);
  res.json({ assets: await getLeastUsed(rawDb, req.tenantId!, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10) });
});

router.get("/analytics/upload-trend", async (req: Request, res: Response) => {
  res.json({ trend: await getUploadTrend(rawDb, req.tenantId!) });
});

router.get("/analytics/storage-trend", async (req: Request, res: Response) => {
  res.json({ trend: await getStorageTrend(rawDb, req.tenantId!) });
});

/**
 * Storage consumption by brand and by department — Roadmap #123.
 *
 * Both breakdowns on one endpoint rather than two, matching /analytics/by-type
 * above (which serves by_type and by_status together): they are the two halves
 * of one panel, the queries are independent, and a client that had to make two
 * calls to render one chart would be paying a round trip for nothing.
 *
 * `total_bytes` is returned alongside so the client can render shares without
 * re-summing, and so a caller can check that the buckets add up — which is the
 * property the "Unassigned" bucket exists to preserve. See the service for why
 * department means division and why library assets are not attributed to one.
 */
router.get("/analytics/storage-breakdown", async (req: Request, res: Response) => {
  const [byBrand, byDepartment] = await Promise.all([
    getStorageByBrand(rawDb, req.tenantId!),
    getStorageByDepartment(rawDb, req.tenantId!),
  ]);
  res.json({
    by_brand: byBrand,
    by_department: byDepartment,
    total_bytes: byBrand.reduce((n, b) => n + b.bytes, 0),
  });
});

router.get("/analytics/pending-pack-shots", async (req: Request, res: Response) => {
  res.json({ packShots: await listPendingApproval(rawDb, req.tenantId!) });
});

export default router;
