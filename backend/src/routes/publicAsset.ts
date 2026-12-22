/**
 * Email-ready image copies — GET /api/public-asset/{token}.{ext} (migration 167).
 *
 * The pictures in an approved email (logos, header images) are fetched by a doctor's mail client with no session,
 * so this route is public. It serves only the fixed, content-named copies that an approver published for email
 * (services/dam/emailPublicAssets.ts): the token is random and unguessable, the bytes of a token never change, and
 * a recalled or retired copy answers 404. Served from the CMS domain — never a storage (S3) address — under /api,
 * which nginx forwards (terraform/nginx.conf proxies /api/ only).
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { resolveEmailAsset, readEmailAssetBytes } from "../services/dam/emailPublicAssets.js";

const router: IRouter = Router();

router.get("/:file", async (req: Request, res: Response): Promise<void> => {
  const m = /^([0-9a-f]{32})\.([a-z0-9]{2,5})$/.exec(String(req.params.file ?? ""));
  const row = m ? await resolveEmailAsset(rawDb, m[1]) : null;
  if (!row || (m && m[2] !== row.ext)) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const etag = `"${row.sha256}"`;
  // The bytes behind a token never change, so a matching ETag is always still good.
  if (req.headers["if-none-match"] === etag) {
    res.status(304).end();
    return;
  }
  let bytes: Buffer;
  try {
    bytes = await readEmailAssetBytes(rawDb, row);
  } catch {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.setHeader("Content-Type", row.mime_type);
  // helmet's default Cross-Origin-Resource-Policy: same-origin would make browsers refuse these pictures in webmail
  // and in the editor's sandboxed preview; they are published images, meant for other people's inboxes.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  // One day, not immutable: the bytes never change, but a recall should take effect within a day.
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("ETag", etag);
  res.send(bytes);
});

export default router;
