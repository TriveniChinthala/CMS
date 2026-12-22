/**
 * PDF of a saved page, for MLR review: the capture's own Chrome (fresh profile, egress proxy) prints the saved HTML
 * with Page.printToPDF. Real text, A4-proportioned pages holding the 1440 px desktop layout, screen CSS (what the
 * reviewer saw, not the site's print style sheet), and everything on the one page shown: tab panels, accordions,
 * <details>, lazy sections, inner scroll boxes.
 *
 * Nothing reaches the network and no page script runs:
 * - the page is written into a private data: document (no file:// or http origin to reach from);
 * - the proxy refuses every hop (no address allowed, no DNS asked), so a stray http(s) URL in the page goes nowhere;
 * - page scripts are switched off (Emulation.setScriptExecutionDisabled). Only our own reveal step below runs (through
 *   DevTools). A 3D page therefore prints the still image the capture kept of its scene.
 */
import fs from "node:fs";
import { CAPTURE_WINDOW, waitFor, withCaptureChrome } from "./chromeCapture.js";
import { WebCaptureError } from "./egress.js";

export const PRINT_TIMEOUT_MS = 90_000;
const LOAD_WAIT_MS = 30_000;
const PRINT_DOCUMENT_URL = "data:text/html,<!doctype%20html><title>CMS%20print</title>";
// A4 proportions, sized so the printable width is CAPTURE_WINDOW's 1440 CSS px at scale 1. Chrome evaluates media
// queries against the paper width, not the scaled layout: real A4 with scale 0.5 gave sites their tablet layout
// (menus folded away). Printed on A4 at fit-to-page this is A4 with 10 mm margins.
const MARGIN_IN = 0.8;
const PAPER_W_IN = Number(CAPTURE_WINDOW.split(",")[0]) / 96 + 2 * MARGIN_IN;
const PAPER_H_IN = (PAPER_W_IN * 297) / 210;

const printFailed = () => new WebCaptureError("pdf_failed", "The PDF of the page could not be made.", 502);

/** Reads a Document property through its prototype getter (named elements cannot shadow it). Prefixed to page-side expressions. */
const DOC = `var DOC = (p) => Object.getOwnPropertyDescriptor(Document.prototype, p).get.call(document);`;

/**
 * Runs in the page before printing (page scripts are off; this is DevTools). Shows what a reader would open: tab
 * panels, accordion bodies (by role, the common class names, or the aria-controls of a tab / expander button),
 * <details>, hidden=until-found, lazy sections and clipped inner scroll boxes. Fixed and sticky bars go into the flow
 * so they print once; full-screen overlays and cookie banners (the viewer helper's rule) are left out.
 * ponytail: role and class-name heuristics, like the viewer helper; menus and pop-ups (in nav/header, role menu or
 * dialog, absolutely positioned) are not opened. Add a class name here when a site's panels stay shut.
 */
const REVEAL = `${DOC}
(() => {
  // Document methods are called through the prototype: a named <img>/<form> (name=querySelectorAll) shadows them on document.
  const D = Document.prototype;
  const qsa = (sel) => D.querySelectorAll.call(document, sel);
  const root = DOC("documentElement");
  const style = D.createElement.call(document, "style");
  style.textContent = "*{content-visibility:visible!important}";
  (qsa("head")[0] || root).append(style);
  const consent = /cookie|consent|gdpr|onetrust|didomi|cmp-|privacy-banner/i;
  const cs = (el) => getComputedStyle(el);
  const set = (el, prop, value) => el.style.setProperty(prop, value, "important");
  const unclip = (el) => {
    const s = cs(el);
    if (s.maxHeight !== "none") set(el, "max-height", "none");
    if (el.scrollHeight > el.clientHeight + 1) set(el, "height", "auto");
    if (s.overflowY !== "visible") set(el, "overflow", "visible");
  };
  const panels = new Set(qsa("[role=tabpanel], .tab-pane, .tab-panel, .accordion-collapse, .accordion-panel, .accordion-body, .collapse, .collapsible-content, [hidden=until-found]"));
  for (const c of qsa("[aria-controls]")) {
    if (!c.matches("[role=tab], [aria-expanded]") || c.closest("nav, header, [role=navigation], [role=menubar]")) continue;
    for (const id of c.getAttribute("aria-controls").split(/\\s+/)) {
      const t = id && D.getElementById.call(document, id);
      if (t) panels.add(t);
    }
  }
  for (const el of panels) {
    if (el.closest("nav, header, [role=navigation], [role=menu], [role=menubar], [role=listbox], [role=dialog]")) continue;
    const s = cs(el);
    if (s.position === "absolute" || s.position === "fixed") continue;
    el.removeAttribute("hidden");
    if (el.getAttribute("aria-hidden") === "true") el.removeAttribute("aria-hidden");
    if (cs(el).display === "none") set(el, "display", "block");
    if (s.visibility === "hidden") set(el, "visibility", "visible");
    if (s.opacity === "0") set(el, "opacity", "1");
    unclip(el);
  }
  // Entrance animations and transitions jump to their end state (print would catch them at their start: hidden).
  for (const a of D.getAnimations.call(document)) {
    try { a.finish(); } catch { /* infinite: left running */ }
  }
  for (const el of qsa("details")) el.open = true;
  for (const el of qsa("img[loading=lazy]")) el.loading = "eager";
  for (const el of qsa("[inert]")) el.removeAttribute("inert");
  const area = innerWidth * innerHeight;
  for (const el of qsa("body *")) {
    const s = cs(el);
    if (s.position === "fixed") {
      const r = el.getBoundingClientRect();
      if (r.width * r.height >= area * 0.5 || consent.test(el.id + " " + el.getAttribute("class"))) set(el, "display", "none");
      else {
        // A bar held to a fixed height (an ISI tray) prints in full once it is in the flow.
        set(el, "position", "static");
        unclip(el);
      }
    } else if (s.position === "sticky") set(el, "position", "static");
    else if ((s.overflowY === "auto" || s.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 1) unclip(el);
  }
  for (const el of [root, DOC("body")]) {
    if (el && cs(el).overflowY !== "visible") set(el, "overflow", "visible");
    if (el) set(el, "height", "auto");
  }
})()`;

/** Prints the saved page at `htmlPath` to PDF and returns its bytes. Throws WebCaptureError (pdf_failed, capture_timeout, capture_aborted, chrome_unavailable). */
export async function printSavedPage(
  htmlPath: string,
  opts: { chromePath: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<Buffer> {
  const html = await fs.promises.readFile(htmlPath, "utf8");
  return withCaptureChrome(
    {
      chromePath: opts.chromePath,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? PRINT_TIMEOUT_MS,
      allow: () => false,
      lookup: () => Promise.reject(new Error("no network while printing")),
      // setScriptExecutionDisabled (below) covers the page's own renderer only; a sandboxed srcdoc frame runs in
      // another one. This switches script off in every frame; DevTools' Runtime.evaluate still works.
      extraArgs: ["--blink-settings=scriptEnabled=false"],
    },
    async ({ browser, signal }) => {
      const { targetId } = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const send = <T = any>(method: string, params: object = {}) => browser.send<T>(method, params, sessionId); // eslint-disable-line @typescript-eslint/no-explicit-any
      const evaluate = async (expression: string, awaitPromise = false) => {
        const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
        if (r.exceptionDetails) throw new Error(`print script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
        return r.result.value;
      };
      await send("Emulation.setScriptExecutionDisabled", { value: true });
      await send("Emulation.setEmulatedMedia", { media: "screen" });
      await send("Page.navigate", { url: PRINT_DOCUMENT_URL });
      await waitFor(() => evaluate(`location.href === ${JSON.stringify(PRINT_DOCUMENT_URL)}`), LOAD_WAIT_MS, printFailed, signal);
      const { frameTree } = await send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
      await send("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
      await waitFor(() => evaluate(`${DOC} DOC("readyState") === "complete"`), LOAD_WAIT_MS, printFailed, signal);
      await evaluate(REVEAL);
      await evaluate(`${DOC} DOC("fonts").ready.then(() => true)`, true);
      // A page that navigated away (meta refresh, any leftover redirect) would print whatever it reached instead.
      if ((await evaluate("location.href")) !== PRINT_DOCUMENT_URL) throw printFailed();
      const { data } = await send<{ data: string }>("Page.printToPDF", {
        paperWidth: PAPER_W_IN,
        paperHeight: PAPER_H_IN,
        marginTop: MARGIN_IN,
        marginBottom: MARGIN_IN,
        marginLeft: MARGIN_IN,
        marginRight: MARGIN_IN,
        printBackground: true,
        preferCSSPageSize: false,
      });
      // ponytail: the PDF comes back in one CDP message (cdp.ts caps a message at 128 MB, about a 96 MB PDF).
      // Use transferMode ReturnAsStream + IO.read if pages ever print that large.
      return Buffer.from(data, "base64");
    },
  );
}
