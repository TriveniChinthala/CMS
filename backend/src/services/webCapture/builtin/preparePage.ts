/**
 * Builtin capture engine, step 2: prepare the loaded page's DOM so Chrome's
 * MHTML snapshot holds what the reader saw. Written from scratch (clean room).
 *
 * Shadow DOM needs no work here: Chrome 131's MHTML serializer already writes
 * every shadow root (open and closed, nested) as `<template shadowmode="…">`
 * at the start of its host. That attribute is MHTML-only, so the converter has
 * to turn it into `shadowrootmode` for the saved HTML.
 */
import { CAPTURE_WINDOW, type SaverContext } from "../chromeCapture.js";
import { SCROLL_MAX_PX, evaluate, type LoadedPage } from "./loadPage.js";

export interface PreparedPage {
  media: string[]; // absolute URLs of video/audio/source src
  webgl: boolean; // some canvas holds a WebGL/WebGL2 context
  hydratedApp: boolean; // server-rendered app markers (selector below)
  runtimeResources: string[]; // performance resource entries with initiatorType fetch | xmlhttprequest | other | img, not data:/blob:
}

const HYDRATED_APP_SELECTOR = "#__nuxt,#__next,#___gatsby,[data-reactroot],[ng-version],[data-v-app],[data-server-rendered],script#__NUXT_DATA__,script#__NEXT_DATA__";
const LAZY_IMAGES_MS = 5_000;
/** Canvases shot per page; the rest are left as they are. */
export const MAX_CANVASES = 200;
/** Time for all canvas screenshots together; canvases not shot by then are left as they are. */
const CANVAS_SHOTS_MAX_MS = 30_000;
/** Entries kept in each of `media` and `runtimeResources`. */
const MAX_PAGE_URLS = 2000;

// Page-side helpers, prepended to each script: `all(sel)` queries the document and every open shadow root;
// `box(el)` is an element's content box (inside border and padding) in viewport coordinates.
const HELPERS = `
  const roots = [document];
  for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = (sel) => roots.flatMap((r) => [...r.querySelectorAll(sel)]);
  const box = (el) => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el), p = (k) => parseFloat(s[k]) || 0;
    const x = r.left + p("borderLeftWidth") + p("paddingLeft"), y = r.top + p("borderTopWidth") + p("paddingTop");
    return { s, x, y, w: r.right - p("borderRightWidth") - p("paddingRight") - x, h: r.bottom - p("borderBottomWidth") - p("paddingBottom") - y };
  };`;
const inPage = (body: string) => `(() => {${HELPERS}\n${body}\n})()`;

interface MarkedCanvas { n: number; gl: boolean; x: number; y: number; w: number; h: number }

// Everything below comes back from page script, which the page can tamper with: checked here, in Node.
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The http(s) URLs in a page-supplied list, normalised, de-duplicated, at most MAX_PAGE_URLS. */
function httpUrls(list: unknown): string[] {
  const out = new Set<string>();
  for (const u of Array.isArray(list) ? list : []) {
    if (out.size >= MAX_PAGE_URLS) break;
    if (typeof u !== "string") continue;
    try {
      const url = new URL(u);
      if (url.protocol === "http:" || url.protocol === "https:") out.add(url.href);
    } catch {
      // not a URL
    }
  }
  return [...out];
}

/** Page-reported canvases with a usable box: finite, non-empty, clamped to the window width and the scroll cap. */
function usableCanvases(list: unknown): MarkedCanvas[] {
  const out: MarkedCanvas[] = [];
  // Read here, not at load: chromeCapture.ts imports this module, so CAPTURE_WINDOW may not exist yet when it loads.
  const windowWidth = Number(CAPTURE_WINDOW.split(",")[0]);
  for (const c of Array.isArray(list) ? list : []) {
    if (out.length >= MAX_CANVASES) break;
    if (!c || !Number.isInteger(c.n) || ![c.x, c.y, c.w, c.h].every(finite)) continue;
    const w = Math.min(c.w, windowWidth);
    const h = Math.min(c.h, SCROLL_MAX_PX);
    if (w > 0 && h > 0) out.push({ n: c.n, gl: c.gl === true, x: c.x, y: c.y, w, h });
  }
  return out;
}

/** Forces lazy images (5 s cap), opens <details> and MediaWiki collapsed boxes, writes form values into attributes, puts a still image of each visible canvas in its place. */
export async function preparePage(ctx: SaverContext, page: LoadedPage): Promise<PreparedPage> {
  const run = <T>(body: string) => evaluate<T>(ctx, page.sessionId, inPage(body));

  // Lazy images and frames load now; typed form values become attributes the snapshot keeps.
  await run(`
    for (const el of all("[loading=lazy]")) el.loading = "eager";
    // Collapsed content opens: no script runs in a saved copy, so a closed box could never be opened. Only <details> and
    // MediaWiki's mw-collapsed (its CSS hides rows by that class, or by hidden=until-found) are known; no guessing at other widgets.
    for (const el of all("details")) el.open = true;
    // Current MediaWiki also marks the hidden rows of a collapsed box with hidden="until-found"; those open too.
    for (const el of all(".mw-collapsible.mw-collapsed")) {
      el.classList.remove("mw-collapsed");
      for (const h of el.querySelectorAll('[hidden="until-found"]')) h.removeAttribute("hidden");
    }
    for (const el of all("input")) {
      if (el.type === "checkbox" || el.type === "radio") el.toggleAttribute("checked", el.checked);
      else if (el.type !== "password" && el.type !== "file") el.setAttribute("value", el.value);
    }
    for (const el of all("textarea")) el.textContent = el.value;
    for (const el of all("option")) el.toggleAttribute("selected", el.selected);`);
  const end = Date.now() + LAZY_IMAGES_MS;
  while (Date.now() < end && !(await run<boolean>(`return all("img").every((i) => i.complete);`))) {
    ctx.signal.throwIfAborted();
    await new Promise((r) => setTimeout(r, 250));
  }

  // WebGL check: a canvas holding a GL context returns null for "2d" and its own context for its GL type.
  // ponytail: there is no way to ask whether a canvas has a context without calling getContext, so a canvas the page
  // never drew on gets an (empty) 2D context here. Harmless: nothing runs in this tab after the snapshot.
  const found = await run<{ canvases: MarkedCanvas[]; webgl: boolean; media: string[]; hydratedApp: boolean; runtimeResources: string[] }>(`
    const canvases = [];
    let webgl = false, n = 0;
    for (const c of all("canvas")) {
      let gl = false;
      try { gl = c.getContext("2d") === null && !!(c.getContext("webgl2") ?? c.getContext("webgl")); } catch {} // transferred to a worker: throws
      webgl ||= gl;
      const b = box(c);
      if (canvases.length >= ${MAX_CANVASES} || b.w < 1 || b.h < 1 || b.s.visibility === "hidden") continue;
      c.setAttribute("data-sciagen-canvas", ++n);
      canvases.push({ n, gl, x: b.x + scrollX, y: b.y + scrollY, w: b.w, h: b.h });
    }
    const http = (u) => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } };
    const media = [...new Set(all("video[src], audio[src], video source[src], audio source[src]").map((e) => e.src).filter(http))];
    const runtimeResources = [...new Set(performance.getEntriesByType("resource")
      .filter((e) => ["fetch", "xmlhttprequest", "other", "img"].includes(e.initiatorType) && http(e.name))
      .map((e) => e.name))];
    return { canvases, webgl, media, hydratedApp: !!document.querySelector(${JSON.stringify(HYDRATED_APP_SELECTOR)}), runtimeResources };`);

  // Screenshot first, insert after: a still that changes the layout must not shift the canvases still to shoot.
  // A canvas that cannot be shot is left as it is rather than failing the capture.
  const stills: Array<MarkedCanvas & { data: string }> = [];
  const shotsEnd = Date.now() + CANVAS_SHOTS_MAX_MS;
  for (const c of usableCanvases(found?.canvases)) {
    ctx.signal.throwIfAborted();
    if (Date.now() > shotsEnd) break;
    try {
      const { data } = await ctx.browser.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        clip: { x: c.x, y: c.y, width: c.w, height: c.h, scale: 1 },
        captureBeyondViewport: true,
      }, page.sessionId);
      if (typeof data === "string") stills.push({ ...c, data });
    } catch {
      // skipped
    }
  }
  for (const s of stills) {
    // 2D: the still takes the canvas's place (and its id, class and style). WebGL: the canvas stays, hidden but keeping
    // its box, for the interactive page to bring back; its still sits over that box, positioned against the same
    // containing block (measured, so any offset parent, transform or fixed position works out).
    await run(`
      const s = ${JSON.stringify({ n: s.n, gl: s.gl })};
      const c = all('canvas[data-sciagen-canvas="' + s.n + '"]')[0];
      if (!c) return;
      // Computed values read now: once the canvas leaves the document its live computed style is empty.
      const b = box(c), display = b.s.display, position = b.s.position, zIndex = b.s.zIndex;
      const img = document.createElement("img");
      img.src = "data:image/png;base64,${s.data}";
      img.setAttribute("data-sciagen-still", s.n);
      if (!s.gl) {
        for (const a of ["id", "class", "style", "title"]) if (c.hasAttribute(a)) img.setAttribute(a, c.getAttribute(a));
        img.width = Math.round(b.w);
        img.height = Math.round(b.h);
        c.replaceWith(img);
        if (getComputedStyle(img).display !== display) img.style.display = display;
        return;
      }
      img.style.cssText = "position:" + (position === "fixed" ? "fixed" : "absolute") + ";left:0;top:0;margin:0;border:0;padding:0;" +
        "max-width:none;max-height:none;width:" + b.w + "px;height:" + b.h + "px;z-index:" + zIndex;
      c.before(img);
      const o = img.getBoundingClientRect();
      img.style.left = b.x - o.left + "px";
      img.style.top = b.y - o.top + "px";
      c.style.visibility = "hidden";`);
  }

  return {
    media: httpUrls(found?.media),
    webgl: found?.webgl === true,
    hydratedApp: found?.hydratedApp === true,
    runtimeResources: httpUrls(found?.runtimeResources),
  };
}
