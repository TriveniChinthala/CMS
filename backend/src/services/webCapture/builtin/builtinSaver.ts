/**
 * The "builtin" capture engine: load the page in the capture Chrome, prepare its DOM, fetch the media the
 * snapshot lacks, take Chrome's MHTML snapshot and turn it into one self-contained HTML file. No browser
 * extension; the Chrome, proxy and post-save checks come from captureWithChrome.
 */
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../../lib/logger.js";
import { WebCaptureError } from "../egress.js";
import { hostOf, type PageSaver, type SaverContext } from "../chromeCapture.js";
import { evaluate, loadPage, type LoadedPage } from "./loadPage.js";
import { preparePage } from "./preparePage.js";
import { MAX_RUNTIME_TOTAL_MB, fetchResources } from "./fetchResources.js";
import { MhtmlParseError, parseMhtml, type MhtmlPart } from "./mhtml.js";
import { mhtmlToHtml, type MhtmlToHtmlOptions, type PageScript } from "./mhtmlToHtml.js";

/** Script elements, and script files, read from one page. */
const MAX_PAGE_SCRIPTS = 2000;

export const builtinSaver: PageSaver = async (ctx) => {
  const page = await loadPage(ctx);
  const prepared = await preparePage(ctx, page);
  const media = await fetchResources(ctx, page, prepared.media);
  // Interactive 3D (spec step 6): the scene's scripts and run-time files go into the file; a server-rendered app keeps its still.
  let keepScripts: MhtmlToHtmlOptions["keepScripts"];
  let scriptFiles: MhtmlPart[] = [];
  if (prepared.webgl && !prepared.hydratedApp) {
    const runtime = await fetchResources(ctx, page, prepared.runtimeResources, { maxTotalBytes: MAX_RUNTIME_TOTAL_MB * 1024 * 1024 });
    const read = await pageScripts(ctx, page);
    keepScripts = { runtime, scripts: read.scripts };
    scriptFiles = read.files;
  }
  const { data } = await ctx.browser.send<{ data: string }>("Page.captureSnapshot", { format: "mhtml" }, page.sessionId);
  let html: string;
  try {
    // latin1: the snapshot's binary parts must come through byte for byte.
    const archive = parseMhtml(Buffer.from(data, "latin1"));
    archive.parts.push(...scriptFiles);
    html = mhtmlToHtml(archive, { pageUrl: ctx.tab.url, savedAt: new Date(), media, keepScripts });
  } catch (e) {
    if (!(e instanceof MhtmlParseError)) throw e;
    logger.warn({ host: hostOf(ctx.url), err: e.message }, "web capture: the page could not be converted");
    throw new WebCaptureError("capture_failed", "The page could not be saved.", 502);
  }
  const filePath = path.join(ctx.downloadsDir, "page.html");
  await fs.promises.writeFile(filePath, html);
  return filePath;
};

/**
 * The page's <script> elements in document order, and every script file its main frame loaded (modules imported by
 * other modules too), as text/javascript archive parts. Chrome's MHTML snapshot keeps neither. The files come from
 * Chrome's memory (Page.getResourceContent) where it still has them, else they are fetched again through the proxy.
 */
export async function pageScripts(ctx: SaverContext, page: LoadedPage): Promise<{ scripts: PageScript[]; files: MhtmlPart[] }> {
  const { browser } = ctx;
  const listed = await evaluate<{ scripts?: unknown; loaded?: unknown } | null>(ctx, page.sessionId, `({
    scripts: [...document.scripts].slice(0, ${MAX_PAGE_SCRIPTS}).map((s) => ({ attrs: [...s.attributes].map((a) => [a.name, a.value]), text: s.hasAttribute("src") ? "" : s.text })),
    loaded: performance.getEntriesByType("resource").filter((e) => e.initiatorType === "script").map((e) => e.name),
  })`);
  // Page script can tamper with what comes back: only well-formed entries are kept.
  const isPair = (a: unknown) => Array.isArray(a) && a.length === 2 && typeof a[0] === "string" && typeof a[1] === "string";
  const scripts = (Array.isArray(listed?.scripts) ? listed.scripts : []).slice(0, MAX_PAGE_SCRIPTS)
    .filter((s): s is PageScript => !!s && typeof s.text === "string" && Array.isArray(s.attrs) && s.attrs.every(isPair));

  await browser.send("Page.enable", {}, page.sessionId); // getResourceContent answers only with the Page domain on
  const { frameTree } = await browser.send<{ frameTree: { frame: { id: string }; resources: Array<{ url: string; type: string }> } }>(
    "Page.getResourceTree", {}, page.sessionId);
  // Chrome's resource tree loses files it dropped from memory (seen: all three.js modules of a page, now and then), so
  // the page's own list of script loads is added.
  const urls = new Set<string>();
  const loaded = Array.isArray(listed?.loaded) ? listed.loaded : [];
  for (const u of [...frameTree.resources.filter((r) => r.type === "Script").map((r) => r.url), ...loaded]) {
    if (urls.size >= MAX_PAGE_SCRIPTS) break;
    if (typeof u !== "string") continue;
    try {
      const url = new URL(u);
      if (url.protocol === "http:" || url.protocol === "https:") urls.add(url.href);
    } catch {
      // not a URL
    }
  }
  const file = (url: string, body: Buffer): MhtmlPart => ({ contentType: "text/javascript", charset: "utf-8", location: url, contentId: null, body });
  const files: MhtmlPart[] = [];
  const missing: string[] = [];
  // Files read from memory and files fetched again share one budget; past it the rest are left out.
  let budget = MAX_RUNTIME_TOTAL_MB * 1024 * 1024;
  for (const url of urls) {
    ctx.signal.throwIfAborted();
    let body: Buffer;
    try {
      const c = await browser.send<{ content: string; base64Encoded: boolean }>(
        "Page.getResourceContent", { frameId: frameTree.frame.id, url }, page.sessionId);
      body = Buffer.from(c.content, c.base64Encoded ? "base64" : "utf8");
    } catch {
      missing.push(url);
      continue;
    }
    if ((budget -= body.length) < 0) break;
    files.push(file(url, body));
  }
  // Not in Chrome's memory any more: fetched again, through the proxy like every other request.
  for (const [url, uri] of await fetchResources(ctx, page, missing, { maxTotalBytes: Math.max(budget, 0) })) {
    files.push(file(url, Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64")));
  }
  return { scripts, files };
}
