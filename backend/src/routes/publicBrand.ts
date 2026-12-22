/**
 * Brand images for Approved Email — GET /api/public-brand/:file.
 *
 * The themed emails (services/crmEmailThemes.ts) show the product logo, the Allergopharma logo and a key visual. An
 * email client fetches them without any session, so this route is public; it serves only the fixed set of files in
 * assets/brand (copied next to the bundle by build.mjs), never a path the caller makes up.
 */
import path from "node:path";
import { Router, type IRouter, type Request, type Response } from "express";
import { readBrandAsset } from "../services/crmBrandAssets.js";

const router: IRouter = Router();

const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg" };

router.get("/:file", (req: Request, res: Response): void => {
  const name = String(req.params.file ?? "");
  const type = TYPES[path.extname(name).toLowerCase()];
  if (!type || !/^[a-z0-9-]+\.(png|jpg)$/.test(name)) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const bytes = readBrandAsset(name);
  if (!bytes) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.setHeader("Content-Type", type);
  // helmet answers every response with Cross-Origin-Resource-Policy: same-origin, which makes a browser refuse these
  // pictures anywhere but on the CMS itself: in the editor's sandboxed preview and in webmail that loads them directly.
  // They are public logos, meant to be shown in other people's inboxes.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(bytes);
});

export default router;
