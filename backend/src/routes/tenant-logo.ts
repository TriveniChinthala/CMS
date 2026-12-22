// Step 16: public per-tenant logo serving.
// Mounted at GET /api/tenants/:tenantId/logo (no auth — logos are
// inherently public branding). Returns 404 if the tenant has no logo set
// so the frontend can fall back to the Sciagen CMS default.

import { Router, type IRouter, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { db } from "../db/pg/index";
import { BRANDING_UPLOAD_DIR, getTenantBranding } from "../services/branding";

const router: IRouter = Router();

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
};

// Public pre-auth branding lookup by slug, used by the login splash so the
// theme (blue, etc.) can be applied before the user is authenticated.
// Returns only safe, public branding fields. 404 if no such tenant.
router.get("/by-slug/:slug/branding", async (req: Request, res: Response) => {
  const slug = String(req.params.slug ?? "").trim().toLowerCase();
  if (!slug) { res.status(404).end(); return; }
  const row = (await db.get(
    `SELECT id, display_name, logo_display_name, primary_color, secondary_color, tagline
       FROM tenants WHERE slug = ? AND status = 'active'`,
    [slug],
  )) as
    | {
        id: number;
        display_name: string | null;
        logo_display_name: string | null;
        primary_color: string | null;
        secondary_color: string | null;
        tagline: string | null;
      }
    | undefined;
  if (!row) { res.status(404).end(); return; }
  // SSO availability flags for the login page (public, non-sensitive).
  const sso = (await db.get(
    `SELECT enabled, enforce, issuer_url, client_id, client_secret_enc
       FROM tenant_sso_settings WHERE tenant_id = ?`,
    [row.id],
  )) as
    | { enabled: number; enforce: number; issuer_url: string; client_id: string; client_secret_enc: string }
    | undefined;
  const ssoUsable = Boolean(
    sso && sso.enabled === 1 && sso.issuer_url && sso.client_id && sso.client_secret_enc,
  );
  res.setHeader("Cache-Control", "public, max-age=60, must-revalidate");
  res.json({
    tenant_id: row.id,
    display_name: row.display_name,
    logo_display_name: row.logo_display_name,
    primary_color: row.primary_color,
    secondary_color: row.secondary_color,
    tagline: row.tagline,
    sso_enabled: ssoUsable,
    sso_enforced: ssoUsable && sso!.enforce === 1,
  });
});

router.get("/:tenantId/logo", async (req: Request, res: Response) => {
  const tenantId = Number(req.params.tenantId);
  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    res.status(404).end();
    return;
  }
  const row = await getTenantBranding(db, tenantId);
  if (!row?.logo_path) {
    res.status(404).end();
    return;
  }
  // `logo_path` is the leaf filename written by routes/admin/branding.ts.
  const leaf = path.basename(row.logo_path);
  const abs = path.join(BRANDING_UPLOAD_DIR, leaf);
  if (!fs.existsSync(abs)) {
    res.status(404).end();
    return;
  }
  const ext = path.extname(leaf).slice(1).toLowerCase();
  res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
  // Short max-age + must-revalidate; the URL itself is versioned by logo_path
  // (timestamped filename), so the practical cache lifetime is "until next upload".
  res.setHeader("Cache-Control", "public, max-age=60, must-revalidate");
  fs.createReadStream(abs).pipe(res);
});

export default router;
