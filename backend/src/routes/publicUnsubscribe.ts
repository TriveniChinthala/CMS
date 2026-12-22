/**
 * Unsubscribe from Approved Email — /api/public/unsubscribe/:token (migration 183).
 *
 * PUBLIC, mounted early like public-view: the doctor has no CMS account; the signed token is the only input.
 *
 *   GET  /:token   the page: what this email was about, and two choices (this product / all promotional email).
 *                  A GET never unsubscribes: mail scanners and link checkers open links, people choose.
 *   POST /:token   the choice (form field scope = product | all) → recorded, delivered to the CRM, confirmation page.
 *                  A POST whose body is "List-Unsubscribe=One-Click" is the RFC 8058 one-click unsubscribe a mail client
 *                  sends from the List-Unsubscribe-Post header: product scope, answered 200 with no page.
 *
 * Every invalid, unknown or expired token gets the same page. No address or name is ever shown or stored from here.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { recordUnsubscribe, verifyUnsubscribeToken } from "../services/crmEmailUnsubscribe.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

const buckets = new Map<string, number[]>();
function allow(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= max) { buckets.set(key, hits); return false; }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 20_000) for (const [k, v] of buckets) if (v.every((t) => now - t >= windowMs)) buckets.delete(k);
  return true;
}
export const resetUnsubscribeLimits = () => buckets.clear();

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Our own page, with its own policy: no script, forms only to this origin, never framed, never indexed. */
function sendPage(res: Response, status: number, title: string, inner: string): void {
  res.status(status);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // After Content-Type: the global HTML sandbox (lib/htmlSandbox.ts) reacts to it; this page needs its form.
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  res.end(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="robots" content="noindex, nofollow"><title>${esc(title)}</title><style>` +
      `body{margin:0;background:#f8fafc;font:16px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a}` +
      `main{max-width:520px;margin:48px auto;padding:0 16px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px}` +
      `h1{font-size:22px;margin:0 0 12px}p{margin:0 0 14px;color:#334155}form{margin:0 0 10px}` +
      `button{width:100%;padding:12px 14px;border-radius:8px;border:1px solid #1e293b;background:#1e293b;color:#fff;font-size:15px;cursor:pointer}` +
      `button.secondary{background:#fff;color:#1e293b}.note{font-size:13px;color:#64748b;margin-top:16px}` +
      `</style></head><body><main><div class="card">${inner}</div></main></body></html>`,
  );
}

const invalidPage = (res: Response) =>
  sendPage(res, 404, "Unsubscribe", `<h1>This unsubscribe link cannot be used</h1>` +
    `<p>The link is incomplete or no longer valid. To stop these emails, reply to the email you received and ask the sender to remove you.</p>`);

function limited(req: Request, res: Response): boolean {
  if (!allow(`ip:${req.ip}`, 30)) {
    res.setHeader("Retry-After", "60");
    sendPage(res, 429, "Unsubscribe", `<h1>Please try again in a minute</h1>`);
    return true;
  }
  return false;
}

router.get("/:token", async (req: Request, res: Response) => {
  if (limited(req, res)) return;
  const verified = await verifyUnsubscribeToken(String(req.params.token));
  if (!verified) { invalidPage(res); return; }
  const product = verified.payload.p && verified.payload.pn ? verified.payload.pn : null;
  const action = `/api/public/unsubscribe/${encodeURIComponent(String(req.params.token))}`;
  sendPage(res, 200, "Unsubscribe",
    `<h1>Unsubscribe</h1>` +
    (product ? `<p>This email was about <strong>${esc(product)}</strong>.</p>` : `<p>Choose which emails you no longer want to receive.</p>`) +
    (product
      ? `<form method="post" action="${action}"><input type="hidden" name="scope" value="product"><button type="submit">Stop emails about ${esc(product)}</button></form>`
      : "") +
    `<form method="post" action="${action}"><input type="hidden" name="scope" value="all"><button type="submit" class="${product ? "secondary" : ""}">Stop all promotional emails</button></form>` +
    `<p class="note">Nothing changes until you choose. If you opened this page by mistake, just close it.</p>`);
});

router.post("/:token", async (req: Request, res: Response) => {
  if (limited(req, res)) return;
  const verified = await verifyUnsubscribeToken(String(req.params.token));
  const body = (req.body ?? {}) as Record<string, unknown>;
  const oneClick = body["List-Unsubscribe"] === "One-Click";
  if (!verified) {
    if (oneClick) { res.status(404).end(); return; }
    invalidPage(res);
    return;
  }
  const scope = oneClick ? "product" : body.scope === "product" ? "product" : body.scope === "all" ? "all" : null;
  if (!scope) { invalidPage(res); return; }
  try {
    const row = await recordUnsubscribe(verified, {
      scope, channel: oneClick ? "one_click" : "link", ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    });
    if (oneClick) { res.status(200).type("text/plain").send("Unsubscribed"); return; }
    const what = row.scope === "product" && row.product_name ? `emails about <strong>${esc(row.product_name)}</strong>` : "all promotional emails";
    sendPage(res, 200, "Unsubscribed",
      `<h1>You are unsubscribed</h1><p>You will no longer receive ${what} from us.</p>` +
      `<p class="note">Your choice has been recorded. You can agree to receive emails again at any time through your representative.</p>`);
  } catch (err) {
    logger.error({ err: (err as Error).message }, "public-unsubscribe: could not record");
    sendPage(res, 503, "Unsubscribe", `<h1>Something went wrong</h1><p>Your choice could not be saved. Please try again in a few minutes.</p>`);
  }
});

export default router;
