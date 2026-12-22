/**
 * Builtin capture engine, step 1: open a tab in the capture Chrome, load the
 * page, let its network settle, scroll it through so lazy content loads, back
 * to the top, settle again. Our CDP client ignores events, so every wait polls
 * the page with Runtime.evaluate.
 */
import { classifyCaptureFailure, isErrorPage, waitFor, type CaptureTab, type SaverContext } from "../chromeCapture.js";

const SETTLE_QUIET_MS = 1500; // no new resource entries for this long = settled
export const SETTLE_MAX_MS = 10_000; // stop waiting for quiet after this
export const SCROLL_MAX_PX = 30_000; // stop scrolling past this page height
export const SCROLL_MAX_MS = 20_000;
/** Pause after each scroll step, for observers and lazy loaders to react. */
const SCROLL_STEP_MS = 200;
/** After a failed navigation, how long the tab gets to reach Chrome's error page. */
const NAV_ERROR_MS = 2_000;

export interface LoadedPage { sessionId: string; frameId: string; targetId: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CAPPED = new Error("capped");

/** Polls `get` like waitFor, but just returns when `ms` runs out. */
async function pollUntil(get: () => Promise<unknown>, ms: number, signal: AbortSignal): Promise<void> {
  await waitFor(get, ms, () => CAPPED, signal).catch((e) => {
    if (e !== CAPPED) throw e;
  });
}

/** Runs `expression` in the page and returns its value; a page-side exception is thrown. */
export async function evaluate<T = any>(ctx: SaverContext, sessionId: string, expression: string, awaitPromise = false): Promise<T> {
  const r = await ctx.browser.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId);
  if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value as T;
}

/** Settled: the page's resource entry count unchanged for SETTLE_QUIET_MS, or SETTLE_MAX_MS gone by. */
async function settle(ctx: SaverContext, sessionId: string): Promise<void> {
  let count = -1;
  let since = Date.now();
  await pollUntil(async () => {
    const n = await evaluate<number>(ctx, sessionId, "performance.getEntriesByType('resource').length");
    if (n !== count) [count, since] = [n, Date.now()];
    return Date.now() - since >= SETTLE_QUIET_MS;
  }, SETTLE_MAX_MS, ctx.signal);
}

/** Scrolls a viewport at a time until the bottom stays put, the page passes SCROLL_MAX_PX, or SCROLL_MAX_MS runs out. */
async function scrollThrough(ctx: SaverContext, sessionId: string): Promise<void> {
  const end = Date.now() + SCROLL_MAX_MS;
  let lastY = -1;
  let still = 0;
  // ponytail: scrolls the window only; a page that scrolls inside a full-height box (body overflow) is not scrolled.
  while (Date.now() < end) {
    ctx.signal.throwIfAborted();
    const y = await evaluate<number | null>(ctx, sessionId, `(() => {
      if ((document.scrollingElement || document.documentElement).scrollHeight > ${SCROLL_MAX_PX}) return null;
      scrollTo({ top: scrollY + innerHeight, behavior: "instant" });
      return scrollY;
    })()`);
    if (y === null) break;
    // At the bottom: one more step gives a loader that appends on reaching it a chance to grow the page.
    if (y === lastY && ++still >= 2) break;
    if (y !== lastY) still = 0;
    lastY = y;
    await sleep(SCROLL_STEP_MS);
  }
  await evaluate(ctx, sessionId, `scrollTo({ top: 0, left: 0, behavior: "instant" })`);
}

/** Opens a tab, navigates, waits for load, settles, scrolls the page through, returns to the top, settles. Updates ctx.tab. */
export async function loadPage(ctx: SaverContext): Promise<LoadedPage> {
  const { browser, signal } = ctx;
  const { targetId } = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  // Chrome keeps 250 resource entries by default; settling and the run-time resource list count all of them.
  // addScriptToEvaluateOnNewDocument only takes effect with the Page domain on.
  await browser.send("Page.enable", {}, sessionId);
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: "performance.setResourceTimingBufferSize(1e6)" }, sessionId);

  const readTab = async (): Promise<CaptureTab & { loaderId: string }> => {
    const { frameTree } = await browser.send<{ frameTree: { frame: { url: string; unreachableUrl?: string; loaderId: string } } }>(
      "Page.getFrameTree", {}, sessionId);
    return { frameUrl: frameTree.frame.url, failedUrl: frameTree.frame.unreachableUrl ?? ctx.url, loaderId: frameTree.frame.loaderId };
  };

  const blankLoader = (await readTab()).loaderId;
  const nav = await browser.send<{ frameId: string; errorText?: string }>("Page.navigate", { url: ctx.url }, sessionId);
  if (nav.errorText) {
    // The reply can beat the tab to Chrome's error page; give it a moment so a failed navigation is reported as one.
    let tab: CaptureTab | null = null;
    await pollUntil(async () => isErrorPage((tab = await readTab())), NAV_ERROR_MS, signal);
    throw classifyCaptureFailure(tab, ctx.proxy.refused);
  }

  // A new document (the page, or one it redirected to by script) has committed and parsed. No cap: a page that
  // never arrives runs into the capture timeout.
  await waitFor(
    async () => (await readTab()).loaderId !== blankLoader && (await evaluate<string>(ctx, sessionId, "document.readyState")) !== "loading",
    Infinity,
    () => new Error("unreachable"),
    signal,
  );
  // ponytail: a sub-resource that never finishes would hold back the load event forever; wait for it at most SETTLE_MAX_MS.
  await pollUntil(async () => (await evaluate<string>(ctx, sessionId, "document.readyState")) === "complete", SETTLE_MAX_MS, signal);

  const tab = await readTab();
  if (isErrorPage(tab)) throw classifyCaptureFailure(tab, ctx.proxy.refused);
  const seen = await evaluate<{ url: string; status: number; type: string }>(ctx, sessionId,
    "({ url: location.href, status: performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0, type: document.contentType })");
  ctx.tab.url = seen.url;
  if (seen.status) ctx.tab.status = seen.status;
  if (seen.type) ctx.tab.contentType = seen.type;

  await settle(ctx, sessionId);
  await scrollThrough(ctx, sessionId);
  await settle(ctx, sessionId);
  return { sessionId, frameId: nav.frameId, targetId };
}
