/**
 * Captures a URL as one self-contained HTML file: headless Chrome for Testing,
 * every request routed through the egress-guard proxy (egress.ts).
 * withCaptureChrome starts and tears down Chrome; a PageSaver (builtin/builtinSaver.ts)
 * does the saving in it; captureWithChrome ties them together and checks
 * the result.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { logger } from "../../lib/logger.js";
import { BULK_JOB_TEMP_ROOT, createJobTempDir, removeJobTempDir } from "../bulkJobs.js";
import { addViewerHelper } from "./viewerHelper.js";
import { connectCdp, type Cdp } from "./cdp.js";
import { builtinSaver } from "./builtin/builtinSaver.js";
import { WebCaptureError, resolvePublicAddresses, startEgressProxy, type EgressProxy, type LookupFn } from "./egress.js";

export const CAPTURE_TIMEOUT_MS = 180_000;
export const CAPTURE_WINDOW = "1440,900";
/** Largest single resource (video, image, font) embedded in a capture; bigger ones are left out. */
export const MAX_RESOURCE_MB = 25;
const DEVTOOLS_WAIT_MS = 15_000;
const POLL_MS = 250;

export interface CaptureResult {
  filePath: string;
  tempDir: string;
  bytes: number;
}

const blockedRedirect = () => new WebCaptureError("blocked_address", "The page redirected to an address that is not allowed.", 400);
const siteUnreachable = () => new WebCaptureError("site_unreachable", "The site could not be reached from the server.", 502);
// Fixed copy: raw CDP or Chrome error text is logged, never shown to users.
const captureFailed = () => new WebCaptureError("capture_failed", "The page could not be saved.", 502);
const HEADER_BYTES = 8192;

/** `host:port` as the egress proxy logs it, or "" for anything else. */
function hopOf(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return "";
  }
}

/** The host of a capture URL, for logs (never the path or query). */
export const hostOf = (raw: string) => {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
};

/** The capture tab as Chrome shows it. */
export interface CaptureTab {
  /** The main frame's URL: chrome-error://... on a failed navigation, about:blank or "" before a page commits. */
  frameUrl: string;
  /** The address that failed to load (the frame's unreachableUrl, else the tab's own). */
  failedUrl: string;
}

/**
 * Why a capture failed, from the capture tab (null: no tab was seen) and the hops the egress proxy refused. Chrome's error page, or a tab
 * that never got a page, means the site was not reached (blocked when the
 * proxy refused that hop); anything else is a page that could not be saved.
 */
export function classifyCaptureFailure(tab: CaptureTab | null, refused: string[]): WebCaptureError {
  if (!tab) return captureFailed();
  if (tab.frameUrl.startsWith("chrome-error://")) return refused.includes(hopOf(tab.failedUrl)) ? blockedRedirect() : siteUnreachable();
  if (tab.frameUrl === "" || tab.frameUrl === "about:blank") return siteUnreachable();
  return captureFailed();
}

export const isErrorPage = (tab: CaptureTab | null) => !!tab?.frameUrl.startsWith("chrome-error://");

/**
 * The address the saved page was really loaded from (after redirects), read
 * from the header comment our converter writes (`<!-- Page saved by Sciagen CMS url: <URL>
 * saved date: …-->`, one item per line). Only a header that leads the file
 * (after at most the doctype and the <html> open tag, within the first 8 KB)
 * counts: a look-alike comment in the page itself is ignored. Null when there
 * is no such header.
 *
 * A second line of defence behind the egress proxy (which already refuses
 * every blocked hop), not a boundary of its own.
 */
export async function savedPageUrl(filePath: string): Promise<string | null> {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEADER_BYTES, 0);
    const head = buf.toString("utf8", 0, bytesRead);
    // Quoted attribute values (and doctype identifiers) are skipped whole, so a ">" inside one can't end the tag early and expose a fake header.
    const comment = /^﻿?\s*(?:<!doctype\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*)?(?:<html\b(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*[\s/]*>\s*)?<!--\s*Page saved by Sciagen CMS\s*\n\s*url:[ \t]*(\S+)\s[^]*?-->/i.exec(head);
    return comment ? comment[1] : null;
  } finally {
    await fh.close();
  }
}

/**
 * The proxy refuses a redirect into a blocked address, but Chrome still shows
 * (and the saver saves) the refusal page; this rejects such a capture.
 * `allow` is the test-only override; it also lifts the port rule so local
 * test servers on random ports pass.
 */
export async function assertSavedPageAllowed(filePath: string, opts: { lookup?: LookupFn; allow?: (ip: string) => boolean }): Promise<void> {
  const raw = await savedPageUrl(filePath);
  if (!raw || raw.startsWith("chrome-error:")) throw siteUnreachable();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw blockedRedirect();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw blockedRedirect();
  if (url.username || url.password) throw blockedRedirect();
  if (!opts.allow && !["", "80", "443"].includes(url.port)) throw blockedRedirect();
  await resolvePublicAddresses(url.hostname, opts.lookup, opts.allow).catch(() => {
    throw blockedRedirect();
  });
}

// Bot-protection interstitials (Cloudflare, Akamai, Imperva, PerimeterX) look
// like a normal page to the saver, which saves them. Only markers of the
// block/challenge page itself: Cloudflare's /cdn-cgi/challenge-platform/ and
// Imperva's /_Incapsula_Resource scripts are injected into normal pages too.
// ponytail: known vendor markers only; add one here when a new vendor slips through.
const BOT_CHECK_MARKERS = /\bcf-chl-|<title>(?:Just a moment\.\.\.|Attention Required! \| Cloudflare|Pardon Our Interruption)<\/title>|errors\.edgesuite\.net|Incapsula incident ID|\bpx-captcha\b/i;
const BOT_CHECK_MAX_BYTES = 2 * 1024 * 1024; // challenge pages are small; a real page this big is not one

/**
 * Refuses a save that is not the page the user asked for: a PDF (Chrome's
 * viewer saves as an empty shell), the site's bot check, or an error page
 * (HTTP 4xx/5xx). Status and type count only when they were seen.
 */
export async function assertSavedPageIsContent(filePath: string, status: number, type = ""): Promise<void> {
  if (type === "application/pdf") {
    throw new WebCaptureError("not_a_web_page", "This address is a PDF file, not a web page. Download the PDF and upload it instead.", 422);
  }
  const { size } = await fs.promises.stat(filePath);
  if (size <= BOT_CHECK_MAX_BYTES && BOT_CHECK_MARKERS.test(await fs.promises.readFile(filePath, "utf8"))) {
    throw new WebCaptureError(
      "blocked_by_site",
      "The site showed a bot check instead of the page, so nothing was saved. Save the page from your browser and upload the file instead.",
      422,
    );
  }
  if (status >= 400) {
    throw new WebCaptureError("page_error", `The site returned an error (HTTP ${status}) for this address, so nothing was saved. Check the link.`, 422);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `get` until it returns a truthy value; throws `fail()` after `ms`, or the abort reason once aborted. */
export async function waitFor<T>(get: () => Promise<T | undefined> | T | undefined, ms: number, fail: () => Error, signal: AbortSignal): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    signal.throwIfAborted();
    try {
      const value = await get();
      if (value) return value;
    } catch {
      // not ready yet
    }
    if (Date.now() > end) throw fail();
    await sleep(POLL_MS);
  }
}

/**
 * Chrome gets a minimal environment, never Node's: a captured page must not be
 * able to read the server's secrets out of the browser's environment
 * (/proc/self/environ and friends). Home and temp point into the capture's own
 * temp dir.
 */
export function chromeEnv(tempDir: string): NodeJS.ProcessEnv {
  const home = path.join(tempDir, "home");
  const tmp = path.join(tempDir, "tmp");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmp, LANG: "en_US.UTF-8" };
  if (process.platform === "win32") {
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
      TEMP: tmp,
      TMP: tmp,
      USERPROFILE: home,
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      APPDATA: path.join(home, "AppData", "Roaming"),
    });
  }
  return env;
}

function launchChrome(chromePath: string, args: string[], env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(chromePath, args, {
      env,
      stdio: "ignore",
      windowsHide: true,
      // Own process group on Linux/macOS so the whole tree can be killed at once.
      detached: process.platform !== "win32",
    });
    child.once("spawn", () => resolve(child));
    child.on("error", (e) => {
      logger.warn({ err: e.message }, "web capture: Chrome could not be started");
      reject(new WebCaptureError("chrome_unavailable", "Chrome could not be started.", 503));
    });
  });
}

/** Kills Chrome and every process it started (renderers, GPU, utility), then waits for the browser to exit. */
async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  if (process.platform === "win32") {
    // child.kill would only end the browser process; /T takes its whole tree.
    await new Promise((r) => execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, r));
  } else {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // group already gone
    }
  }
  child.kill("SIGKILL");
  await exited;
}

/**
 * Boot only — nothing can be capturing yet: remove the web-capture-* temp dirs
 * (Chrome profile, partial download) a killed process left behind.
 */
export async function removeStaleCaptureDirs(root = BULK_JOB_TEMP_ROOT): Promise<number> {
  const names = await fs.promises.readdir(root).catch(() => [] as string[]);
  const stale = names.filter((n) => n.startsWith("web-capture-"));
  for (const n of stale) {
    await fs.promises
      .rm(path.join(root, n), { recursive: true, force: true, maxRetries: 3 })
      .catch((e) => logger.warn({ dir: n, err: (e as Error).message }, "web capture: could not remove a stale temp dir"));
  }
  return stale.length;
}

/** The page in the capture tab as the saver last saw it (the timeout message and the content checks read it). */
export interface CapturedTab {
  url: string;
  /** HTTP status of the page (0: not seen; a page saved before it was seen goes unchecked). */
  status: number;
  /** Its document.contentType, likewise "" when not seen. */
  contentType: string;
}

export interface SaverContext {
  browser: Cdp;
  url: string;
  downloadsDir: string;
  signal: AbortSignal;
  proxy: EgressProxy;
  /** Savers keep this up to date as they see the page (url after redirects, HTTP status, content type). */
  tab: CapturedTab;
}

/** Saves the page and returns the path of the .html it wrote. Throws WebCaptureError on a classified failure. */
export type PageSaver = (ctx: SaverContext) => Promise<string>;

/**
 * Temp dirs, egress proxy, Chrome (base flags + extraArgs), DevTools port, CDP; runs fn; always kills Chrome and
 * closes the proxy; removes the temp dir unless fn succeeded and keepTempDir is set. captureWithChrome is built on it;
 * the builtin engine's Chrome tests use it directly.
 *
 * The whole run (DevTools port, CDP, fn) races the timeout, a Chrome crash and the caller's abort signal.
 * `url` is what ctx.url and the first ctx.tab.url start as ("" when fn needs no page address).
 */
export async function withCaptureChrome<T>(
  opts: {
    chromePath: string;
    extraArgs?: string[];
    lookup?: LookupFn;
    allow?: (ip: string) => boolean;
    /** Aborting kills Chrome, removes the temp dir and rejects with capture_aborted (server shutdown). */
    signal?: AbortSignal;
    keepTempDir?: boolean;
    url?: string;
    timeoutMs?: number;
  },
  fn: (ctx: SaverContext, tempDir: string) => Promise<T>,
): Promise<T> {
  const url = opts.url ?? "";
  const tempDir = await createJobTempDir("web-capture-");
  const profileDir = path.join(tempDir, "profile");
  const downloadsDir = path.join(tempDir, "downloads");
  const abort = new AbortController();
  const signal = abort.signal;
  let proxy: EgressProxy | undefined;
  let chrome: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  let timer: NodeJS.Timeout | undefined;
  let ok = false;
  const tab: CapturedTab = { url, status: 0, contentType: "" };
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      const err = new WebCaptureError("capture_aborted", "The capture was stopped because the server restarted.", 503);
      abort.abort(err);
      reject(err);
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => undefined); // raced below; never an unhandled rejection

  const run = async (): Promise<T> => {
    const port = await waitFor(
      async () => Number((await fs.promises.readFile(path.join(profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0]),
      DEVTOOLS_WAIT_MS,
      () => new WebCaptureError("chrome_unavailable", "Chrome did not open its DevTools port.", 503),
      signal,
    );
    const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    cdp = await connectCdp(version.webSocketDebuggerUrl);
    return fn({ browser: cdp, url, downloadsDir, signal, proxy: proxy!, tab }, tempDir);
  };

  try {
    await fs.promises.mkdir(path.join(profileDir, "Default"), { recursive: true });
    await fs.promises.mkdir(downloadsDir);
    const env = chromeEnv(tempDir);
    for (const dir of [env.HOME!, env.TMPDIR!, env.LOCALAPPDATA, env.APPDATA]) if (dir) await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(
      path.join(profileDir, "Default", "Preferences"),
      JSON.stringify({ download: { default_directory: downloadsDir, prompt_for_download: false } }),
    );
    signal.throwIfAborted();
    proxy = await startEgressProxy({ lookup: opts.lookup, allow: opts.allow });
    signal.throwIfAborted();
    chrome = await launchChrome(opts.chromePath, [
      "--headless=new",
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      // Carousels and sticky bars write their sizes into the saved page; size
      // them for a desktop screen, not headless Chrome's smaller default.
      `--window-size=${CAPTURE_WINDOW}`,
      `--proxy-server=http://127.0.0.1:${proxy.port}`,
      "--proxy-bypass-list=<-loopback>",
      // WebRTC UDP would otherwise bypass --proxy-server.
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ...(opts.extraArgs ?? []),
      "about:blank",
    ], env);
    const browserProcess = chrome;

    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Say why when the proxy saw it happen to the page's own address. Not
        // just any refusal: Chrome's background traffic and a page's
        // sub-resources get refused too.
        const hop = hopOf(tab.url);
        const err = proxy!.refused.includes(hop)
          ? new WebCaptureError("capture_timeout", "The page took too long to save. It tried to load an address that is not allowed.", 504)
          : proxy!.unreachable.includes(hop)
            ? siteUnreachable()
            : new WebCaptureError("capture_timeout", "The page took too long to save.", 504);
        abort.abort(err);
        reject(err);
      }, opts.timeoutMs ?? CAPTURE_TIMEOUT_MS);
    });
    const crashed = new Promise<never>((_, reject) =>
      browserProcess.once("exit", () => reject(new WebCaptureError("capture_failed", "Chrome exited during the capture.", 502))),
    );
    const result = await Promise.race([run(), timedOut, crashed, aborted]);
    ok = true;
    return result;
  } catch (e) {
    if (e instanceof WebCaptureError) throw e;
    logger.warn({ host: hostOf(url), err: (e as Error).message }, "web capture: the capture failed");
    throw captureFailed();
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort!);
    abort.abort(); // stops any poller still running
    cdp?.close();
    if (chrome) await killChrome(chrome);
    if (proxy) {
      if (proxy.refused.length) logger.debug({ url, refused: proxy.refused }, "web capture: egress proxy refused requests");
      await proxy.close();
    }
    // Windows can hold profile files for a moment after Chrome dies; rm retries on EBUSY/EPERM.
    await fs.promises
      .rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      .catch((e) => logger.warn({ dir: profileDir, err: (e as Error).message }, "web capture: could not remove the Chrome profile"));
    if (!(ok && opts.keepTempDir)) await removeJobTempDir(tempDir);
  }
}

export async function captureWithChrome(
  url: string,
  opts: {
    chromePath: string;
    timeoutMs?: number;
    /** Test-only extra Chrome flags (e.g. --disable-popup-blocking). */
    chromeArgs?: string[];
    lookup?: LookupFn;
    allow?: (ip: string) => boolean;
    /** Aborting kills Chrome, removes the temp dir and rejects with capture_aborted (server shutdown). */
    signal?: AbortSignal;
  },
): Promise<CaptureResult> {
  return withCaptureChrome(
    {
      chromePath: opts.chromePath,
      extraArgs: opts.chromeArgs,
      lookup: opts.lookup,
      allow: opts.allow,
      signal: opts.signal,
      keepTempDir: true,
      url,
      timeoutMs: opts.timeoutMs,
    },
    async (ctx, tempDir) => {
      const filePath = await builtinSaver(ctx);
      try {
        await assertSavedPageAllowed(filePath, opts);
        await assertSavedPageIsContent(filePath, ctx.tab.status, ctx.tab.contentType);
      } catch (e) {
        await fs.promises.rm(filePath, { force: true });
        throw e;
      }
      // The checks above have confirmed the header names the page, so it is never null here.
      const bytes = await addViewerHelper(filePath, (await savedPageUrl(filePath))!);
      return { filePath, tempDir, bytes };
    },
  );
}

