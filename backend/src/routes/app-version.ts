// Public / tenant-scoped application version reads.
// Prefer tenant assignment when the session belongs to a tenant user;
// otherwise fall back to the platform system version.
// Write path lives under /api/platform/app-version (requireSuperAdmin).

import { Router, type IRouter, type Request, type Response } from "express";
import {
  getEffectiveVersionForTenant,
  getCurrentVersion,
  listTenantVersionHistory,
} from "../services/appVersion.js";
import { requireUser } from "../middleware/auth.js";
import { db } from "../db/pg/index.js";

const router: IRouter = Router();

// GET /api/app-version[?tenant=slug] — no auth required (display label only;
// not sensitive). The ONE source of every version label in the UI (login,
// sidebar, profile, platform screens): tenant assignment if any, else the
// platform version, which deploys auto-sync from APP_VERSION / VERSION.
router.get("/app-version", async (req: Request, res: Response) => {
  try {
    let tenantId =
      req.session?.userType === "user" && req.session.tenantId
        ? req.session.tenantId
        : null;
    // L2: the login page knows the organisation only by its slug (?tenant= /
    // the slug field). Resolving it here makes the login page show exactly
    // what the sidebar will show after sign-in — one resolver for both.
    // Slugs are already public (pre-auth branding); unknown ones fall back.
    const slug = typeof req.query.tenant === "string" ? req.query.tenant.trim().toLowerCase() : "";
    if (tenantId === null && slug) {
      const row = (await db.get("SELECT id FROM tenants WHERE slug = ? AND status = 'active'", [slug])) as
        | { id: number } | undefined;
      tenantId = row?.id ?? null;
    }
    const current = await getEffectiveVersionForTenant(tenantId);
    if (!current) {
      res.status(404).json({ error: "version_not_configured" });
      return;
    }
    res.json({
      version: current.version,
      display_label: current.display_label,
      source: current.source,
      scope: current.scope,
      assignment_mode: current.assignment_mode ?? null,
      updated_at: current.updated_at,
    });
  } catch (err) {
    res.status(500).json({ error: "server_error", detail: (err as Error).message });
  }
});

// GET /api/app-version/history — tenant-isolated assignment history.
// Only the caller's tenant rows are returned (never other tenants).
router.get("/app-version/history", requireUser, async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const [effective, platform, history] = await Promise.all([
      getEffectiveVersionForTenant(tenantId),
      getCurrentVersion(),
      listTenantVersionHistory(tenantId, 50),
    ]);
    if (!effective) {
      res.status(404).json({ error: "version_not_configured" });
      return;
    }
    res.json({
      current: {
        version: effective.version,
        display_label: effective.display_label,
        source: effective.source,
        scope: effective.scope,
        assignment_mode: effective.assignment_mode ?? null,
        updated_at: effective.updated_at,
      },
      platform_version: platform
        ? { version: platform.version, display_label: platform.display_label }
        : null,
      history,
    });
  } catch (err) {
    res.status(500).json({ error: "server_error", detail: (err as Error).message });
  }
});

export default router;
