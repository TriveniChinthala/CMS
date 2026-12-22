/**
 * Public, view-only document links for approved emails — /api/public-view/*.
 *
 * ---------------------------------------------------------------------------
 * THIS ROUTER IS PUBLIC AND MUST BE MOUNTED EARLY (same hazard as the tracking
 * router): a doctor's browser has no CMS account, and a router-wide requireUser
 * mounted earlier would answer every request with a session 401.
 * ---------------------------------------------------------------------------
 * The doctor is busy, so the link opens the document straight away: the link IS
 * the credential. What keeps that safe:
 *  1. the link token is unguessable and is the only input (no tenant, document
 *     id or path is ever taken from the caller); every failure is the SAME 404;
 *  2. requests must be same-origin (Sec-Fetch-* / Origin): other sites, iframes,
 *     embeds and direct address-bar navigation to the file are refused;
 *  3. every request re-checks the live document (approved, current, unexpired,
 *     promotional, not withdrawn) and the link (not revoked / expired), so a
 *     recall or withdrawal ends access at once;
 *  4. the file is streamed by the CMS (no storage URL), never cached, with
 *     frame/CORP/CSP headers; requests are rate limited per IP and per link.
 *
 * GET /public-view/:token        → { title, documentNumber, versionLabel, kind, expiresAt, fileUrl }
 * GET /public-view/:token/file   → the approved rendition, inline
 */

import fs from "node:fs";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import {
  resolveViewLink,
  readViewFile,
  recordViewEvent,
  type ResolvedView,
} from "../services/crmEmailViewLinks.js";

const router: IRouter = Router();

// ---------------------------------------------------------------------------
// Tiny in-memory sliding-window limiter (per process; the IP is the real guard)
// ---------------------------------------------------------------------------
const buckets = new Map<string, number[]>();
function allow(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    buckets.set(key, hits);
    return false;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 20_000) {
    for (const [k, v] of buckets) if (v.every((t) => now - t >= windowMs)) buckets.delete(k);
  }
  return true;
}
/** Test hook: forget all rate-limit history. */
export const resetPublicViewLimits = () => buckets.clear();
export const PUBLIC_VIEW_IP_LIMIT = 300; // pdf.js and video issue many range requests
export const PUBLIC_VIEW_TOKEN_LIMIT = 600;

function harden(res: Response): void {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  // Never framed or embedded by another site, and never readable cross-origin.
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
}

const notAvailable = (res: Response) => {
  res.status(404).json({ error: "not_available" });
};

function limited(req: Request, res: Response, token: string): boolean {
  if (!allow(`ip:${req.ip}`, PUBLIC_VIEW_IP_LIMIT) || !allow(`tok:${token.slice(0, 24)}`, PUBLIC_VIEW_TOKEN_LIMIT)) {
    res.setHeader("Retry-After", "60");
    res.status(429).json({ error: "too_many_requests" });
    return true;
  }
  return false;
}

const requestHost = (req: Request) => (req.get("x-forwarded-host") ?? req.get("host") ?? "").split(",")[0].trim();

/**
 * Is this request made by our own page? Browsers label every request with
 * Sec-Fetch-Site; Origin is the fallback. A request that carries neither
 * (curl, old clients) is judged by the session cookie alone, which is
 * SameSite=Strict and so is never attached to a cross-site request anyway.
 */
function fromOwnPage(req: Request): boolean {
  const site = req.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const dest = req.get("sec-fetch-dest");
  if (dest && ["document", "iframe", "frame", "embed", "object"].includes(dest)) return false;
  const origin = req.get("origin");
  if (origin) {
    try {
      return new URL(origin).host === requestHost(req);
    } catch {
      return false;
    }
  }
  return true;
}

const clientCtx = (req: Request) => ({ ip: req.ip, userAgent: req.get("user-agent") });

const filePath = (token: string) => `/api/public-view/${encodeURIComponent(token)}/file`;

/** Resolve the link and enforce the checks every route shares. null = already answered. */
async function gate(req: Request, res: Response): Promise<{ token: string; view: ResolvedView } | null> {
  harden(res);
  const token = String(req.params.token ?? "");
  if (limited(req, res, token)) return null;
  const r = await resolveViewLink(rawDb, token);
  if (!r.ok) {
    if (r.linkId && r.tenantId) await recordViewEvent(rawDb, r.linkId, r.tenantId, "denied", clientCtx(req), r.reason);
    notAvailable(res);
    return null;
  }
  if (!fromOwnPage(req)) {
    await recordViewEvent(rawDb, r.view.linkId, r.view.tenantId, "blocked", clientCtx(req), "cross_site");
    notAvailable(res);
    return null;
  }
  return { token, view: r.view };
}

router.get("/:token", async (req: Request, res: Response): Promise<void> => {
  const g = await gate(req, res);
  if (!g) return;
  const { token, view: v } = g;
  await recordViewEvent(rawDb, v.linkId, v.tenantId, "open", clientCtx(req));
  res.json({
    title: v.title,
    documentNumber: v.documentNumber,
    versionLabel: v.versionLabel,
    kind: v.file.kind,
    expiresAt: v.expiresAt,
    fileUrl: filePath(token),
  });
});

router.get("/:token/file", async (req: Request, res: Response): Promise<void> => {
  const g = await gate(req, res);
  if (!g) return;
  const v = g.view;
  const data = await readViewFile(v);
  if (!data) {
    notAvailable(res);
    return;
  }

  res.setHeader("Content-Type", v.file.mime);
  // `inline` and no filename: nothing in the response invites a "save as".
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
  res.setHeader("Accept-Ranges", "bytes");

  const total = data.size;
  const range = req.headers.range;
  let start = 0;
  let end = total - 1;
  let partial = false;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m || (m[1] === "" && m[2] === "")) {
      res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
      return;
    }
    if (m[1] === "") {
      start = Math.max(0, total - Math.min(parseInt(m[2], 10), total));
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === "" ? total - 1 : parseInt(m[2], 10);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start < 0 || end >= total) {
      res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
      return;
    }
    partial = true;
  }
  if (!partial || start === 0) {
    await recordViewEvent(rawDb, v.linkId, v.tenantId, "file", { ip: req.ip, userAgent: req.get("user-agent") });
  }
  if (partial) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
  }
  res.setHeader("Content-Length", String(end - start + 1));
  if (data.buffer) {
    res.end(data.buffer.subarray(start, end + 1));
  } else {
    fs.createReadStream(data.absPath!, { start, end }).pipe(res);
  }
});

export default router;
