import type { Request, Response, NextFunction } from "express";

/** No scripts, no plugins, no forms, no network: the SVG can only draw itself. */
export const SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/**
 * CMS-248: an uploaded SVG can carry <script> or event handlers. Whatever route
 * serves one — document files, DAM, share links, CDN, brand portal — this makes
 * the response sandboxed, so opening it directly can never run script in the
 * app's origin. Shown in an <img>, as the UI does, it renders as normal.
 *
 * Done by watching the Content-Type a route sets, rather than at each of the
 * file-serving routes, so a route added later is covered too.
 */
export function sandboxSvgResponses(_req: Request, res: Response, next: NextFunction): void {
  const setHeader = res.setHeader.bind(res);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() === "content-type" && String(value).toLowerCase().startsWith("image/svg+xml")) {
      setHeader("Content-Security-Policy", SVG_CSP);
      setHeader("X-Content-Type-Options", "nosniff");
    }
    return setHeader(name, value);
  }) as Response["setHeader"];
  next();
}
