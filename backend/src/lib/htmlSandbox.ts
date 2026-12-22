import type { Request, Response, NextFunction } from "express";

/**
 * Opaque origin (no allow-same-origin): script in a served page can run but can
 * never touch the app's cookies, storage or API. Network is limited to loading
 * the page's own resources; connect-src stays closed so it cannot call out.
 */
export const HTML_CSP =
  "sandbox allow-scripts allow-popups; default-src 'none'; " +
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob: https:; " +
  "style-src 'self' 'unsafe-inline' data: https:; " +
  "img-src 'self' data: blob: https:; media-src data: blob: https:; font-src data: https:; " +
  "connect-src data: blob:; frame-src data: blob:; worker-src blob: data:; " +
  "form-action 'none'; frame-ancestors 'self'";

/**
 * Apart from the API docs, the API serves no app pages, so every text/html
 * response (uploaded or captured pages, brief and MLR exports, email previews)
 * is content, not app UI. Same
 * Content-Type watching as sandboxSvgResponses; setting the header again also
 * replaces the one helmet() set earlier.
 */
// Swagger UI (routes/docs.ts, under both /api and /api/v1) is the one app page
// the API serves; it needs same-origin script and fetch, so it keeps helmet's policy.
const DOCS_PATH = /^\/api(\/v1)?\/docs(\/|$)/;

export function sandboxHtmlResponses(req: Request, res: Response, next: NextFunction): void {
  if (DOCS_PATH.test(req.path)) return next();
  const setHeader = res.setHeader.bind(res);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() === "content-type" && String(value).toLowerCase().startsWith("text/html")) {
      setHeader("Content-Security-Policy", HTML_CSP);
      setHeader("X-Content-Type-Options", "nosniff");
    }
    return setHeader(name, value);
  }) as Response["setHeader"];
  next();
}
