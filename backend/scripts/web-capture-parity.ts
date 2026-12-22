// Checks the web capture engine on a list of sites.
//
//   WEB_CAPTURE_CHROME_PATH=... node --import tsx/esm scripts/web-capture-parity.ts <sites.txt> <out.md>
//
// Every URL is captured (captureWithChrome). Each saved page is then opened in a separate Chrome at 1440x900, served
// from a local server under HTML_CSP, with the egress proxy letting it reach 127.0.0.1 only (so the page is viewed as
// it would be offline), and scrolled through. Measured: visible text length, images loaded / total, video and audio
// elements, document height, page script errors, CSP blocks, addresses it tried to reach, and whether a WebGL canvas
// is live (its pixels change when dragged over). Writes a markdown table with a verdict per site to <out.md>, and
// the raw numbers to <out.md>.json. The verdict needs no baseline: the page must be saved (or refused with a content
// error: bot check, HTTP error, not a web page), open with no page script errors, and a live WebGL canvas must still
// respond to a drag. Compare text and image counts with docs/web-capture-engine-parity.md by eye.
//
// IPV4=1 resolves hosts to IPv4 only, for a network whose DNS answers NAT64 addresses the egress guard refuses.
// Exit code 1 when any site FAILs.
import fs from "node:fs";
import http from "node:http";
import dns from "node:dns";
import { captureWithChrome, withCaptureChrome } from "../src/services/webCapture/chromeCapture.js";
import { removeJobTempDir } from "../src/services/bulkJobs.js";
import { HTML_CSP } from "../src/lib/htmlSandbox.js";

interface View {
  text: number;
  images: number;
  imagesLoaded: number;
  media: number;
  height: number;
  scriptErrors: string[];
  csp: string[];
  external: string[];
  /** Interactive 3D: none, still (WebGL canvas kept as an image only), static (live canvas, a drag changes nothing), live. */
  gl: "none" | "still" | "static" | "live";
}
interface Run { outcome: string; detail?: string; bytes?: number; seconds: number; view?: View; viewError?: string }
interface Site { url: string; run?: Run; verdict?: string; reasons: string[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UNREACHABLE = ["site_unreachable", "blocked_address"];
// ponytail: Chrome's own start-up traffic, seen on every viewer run whatever the page; a page that loads one of these
// itself goes unnoticed here (its CSP blocks and missing images still show).
const CHROME_OWN = ["clients2.google.com:80", "accounts.google.com:443", "www.google.com:443", "content-autofill.googleapis.com:443"];

// Before any page script: page errors, CSP blocks and WebGL contexts are recorded for the measurement.
const PROBE = `window.__parity = { errors: [], csp: [] };
addEventListener("error", (e) => { if (e instanceof ErrorEvent) __parity.errors.push(String(e.message).slice(0, 200)); }, true);
addEventListener("unhandledrejection", (e) => __parity.errors.push("unhandled rejection: " + String(e.reason).slice(0, 200)));
addEventListener("securitypolicyviolation", (e) => __parity.csp.push(e.violatedDirective + " " + String(e.blockedURI).slice(0, 120)));
const getContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
  const c = getContext.call(this, type, ...rest);
  if (c && /webgl/i.test(type)) this.__parityGl = true;
  return c;
};`;

const MEASURE = `(() => {
  const imgs = [...document.images];
  return {
    text: (document.body?.innerText ?? "").replace(/\\s+/g, " ").trim().length,
    images: imgs.length,
    imagesLoaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
    media: document.querySelectorAll("video, audio").length,
    height: (document.scrollingElement || document.documentElement).scrollHeight,
    scriptErrors: __parity.errors,
    csp: __parity.csp,
    still: !!document.querySelector("canvas[data-sciagen-canvas]") && !!document.querySelector("img[data-sciagen-still]"),
  };
})()`;

// The largest visible canvas holding a WebGL context, scrolled to the middle of the viewport.
const LIVE_CANVAS = `(() => {
  const vis = (el) => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && r.width >= 50 && r.height >= 50; };
  const c = [...document.querySelectorAll("canvas")].filter((c) => c.__parityGl && vis(c))
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!c) return null;
  c.scrollIntoView({ block: "center", behavior: "instant" });
  const r = c.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, sx: scrollX, sy: scrollY };
})()`;

/** Opens the saved page in a Chrome that can reach 127.0.0.1 only and measures it. */
async function view(html: string, chromePath: string): Promise<View> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.url !== "/") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": HTML_CSP }).end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const pageUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    return await withCaptureChrome(
      { chromePath, allow: (ip) => ip === "127.0.0.1", extraArgs: ["--disable-background-networking", "--disable-component-update"] },
      async (ctx) => {
        const send = <T = any>(m: string, p: object = {}, sid?: string) => ctx.browser.send<T>(m, p, sid);
        const { targetId } = await send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
        await send("Page.enable", {}, sessionId);
        await send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE }, sessionId);
        const ev = async <T = any>(expression: string): Promise<T> => {
          const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        };
        await send("Page.navigate", { url: pageUrl }, sessionId);
        for (let end = Date.now() + 30_000; Date.now() < end; await sleep(250)) {
          if ((await ev<string>("document.readyState").catch(() => "")) === "complete") break;
        }
        await sleep(2000);
        // Scrolled through like a reader would (lazy images, scroll-started scenes), then back to the top.
        for (let end = Date.now() + 20_000, lastY = -1; Date.now() < end; await sleep(150)) {
          const y = await ev<number>(`scrollTo({ top: scrollY + innerHeight, behavior: "instant" }), scrollY`);
          if (y === lastY || y > 30_000) break;
          lastY = y;
        }
        await ev(`scrollTo({ top: 0, behavior: "instant" })`);
        await sleep(1500);
        const m = await ev<View & { still: boolean }>(MEASURE);

        let gl: View["gl"] = m.still ? "still" : "none";
        type Box = { x: number; y: number; w: number; h: number; sx: number; sy: number };
        const live = await ev<Box | null>(LIVE_CANVAS);
        if (live) {
          await sleep(10_000); // scenes often start only once visible, and big models take a while
          const box = await ev<Box>(LIVE_CANVAS);
          // The mouse takes viewport coordinates, the screenshot clip page ones.
          const x = Math.max(0, box.x), y = Math.max(0, box.y);
          const clip = { x: x + box.sx, y: y + box.sy, width: Math.min(box.w, 1440 - x), height: Math.min(box.h, 900 - y), scale: 0.5 };
          const shot = async () => (await send<{ data: string }>("Page.captureScreenshot", { format: "png", clip }, sessionId)).data;
          const before = await shot();
          const cx = x + clip.width / 2, cy = y + clip.height / 2;
          const mouse = (p: object) => send("Input.dispatchMouseEvent", p, sessionId);
          await mouse({ type: "mouseMoved", x: cx, y: cy });
          await mouse({ type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 });
          for (let i = 1; i <= 20; i++) {
            await mouse({ type: "mouseMoved", x: cx + i * 10, y: cy + i * 3, button: "left", buttons: 1 });
            await sleep(16);
          }
          await mouse({ type: "mouseReleased", x: cx + 200, y: cy + 60, button: "left", buttons: 0, clickCount: 1 });
          await sleep(500);
          gl = (await shot()) !== before ? "live" : "static";
        }
        const external = [...new Set([...ctx.proxy.refused, ...ctx.proxy.unreachable].filter((h) => !CHROME_OWN.includes(h))
          .concat(requests.filter((r) => r !== "/").map((r) => `local ${r}`)))];
        return { text: m.text, images: m.images, imagesLoaded: m.imagesLoaded, media: m.media, height: m.height, scriptErrors: m.scriptErrors, csp: m.csp, external, gl };
      },
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function run(url: string, chromePath: string): Promise<Run> {
  const lookup = process.env.IPV4 ? (host: string) => dns.promises.lookup(host, { all: true, family: 4 }) : undefined;
  const start = Date.now();
  let html: string;
  let bytes: number;
  try {
    const r = await captureWithChrome(url, { chromePath, lookup });
    html = await fs.promises.readFile(r.filePath, "utf8");
    bytes = r.bytes;
    await removeJobTempDir(r.tempDir);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { outcome: err.code ?? "error", detail: err.message, seconds: (Date.now() - start) / 1000 };
  }
  const result: Run = { outcome: "saved", bytes, seconds: (Date.now() - start) / 1000 };
  try {
    result.view = await view(html, chromePath);
  } catch (e) {
    result.viewError = (e as Error).message;
  }
  return result;
}

const CONTENT_REFUSALS = ["blocked_by_site", "page_error", "not_a_web_page"];

/** Absolute thresholds (no baseline): any one failed makes the site FAIL. */
function judge(site: Site): void {
  const r = site.run!;
  if (UNREACHABLE.includes(r.outcome)) {
    site.verdict = "unreachable here";
    site.reasons.push(r.outcome);
    return;
  }
  if (CONTENT_REFUSALS.includes(r.outcome)) {
    site.verdict = "PASS";
    site.reasons.push(`refused: ${r.outcome}`);
    return;
  }
  if (r.outcome !== "saved") site.reasons.push(`not saved (${r.outcome})`);
  if (r.viewError) site.reasons.push(`could not view (${r.viewError})`);
  const v = r.view;
  if (v?.scriptErrors.length) site.reasons.push(`${v.scriptErrors.length} page script error(s): ${v.scriptErrors.slice(0, 3).join(" | ")}`);
  if (v?.gl === "static") site.reasons.push("3D: live canvas does not respond to a drag");
  site.verdict = site.reasons.length ? "FAIL" : "PASS";
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

function report(sites: Site[]): string {
  const out = [
    `# Web capture engine check`,
    ``,
    `Run ${new Date().toISOString()}. Viewer: Chrome 1440x900, HTML_CSP, reaches 127.0.0.1 only.`,
    ``,
    `| Site | Outcome | MB | s | Text | Images loaded / total | Video+audio | Height | Script errors | CSP blocks | Tried to reach | 3D |`,
    `|---|---|---|---|---|---|---|---|---|---|---|---|`,
  ];
  for (const s of sites) {
    const r = s.run!;
    const v = r.view;
    const outcome = r.outcome === "saved" ? (r.viewError ? `saved (view failed: ${r.viewError})` : "saved") : `${r.outcome}${r.detail ? `: ${r.detail}` : ""}`;
    out.push(`| ${cell(s.url)} | ${cell(outcome)} | ${r.bytes ? (r.bytes / 1e6).toFixed(1) : ""} | ${r.seconds.toFixed(0)} | ` +
      (v ? `${v.text} | ${v.imagesLoaded} / ${v.images} | ${v.media} | ${v.height} | ${v.scriptErrors.length} | ${v.csp.length} | ${v.external.length} | ${v.gl} |` : `| | | | | | | |`));
  }
  if (sites.some((s) => s.verdict)) {
    out.push(``, `## Verdicts`, ``, `| Site | Verdict | Why |`, `|---|---|---|`);
    for (const s of sites) out.push(`| ${cell(s.url)} | ${s.verdict ?? ""} | ${cell(s.reasons.join("; "))} |`);
  }
  return out.join("\n") + "\n";
}

const [sitesFile, outFile] = process.argv.slice(2);
const chromePath = process.env.WEB_CAPTURE_CHROME_PATH;
if (!sitesFile || !outFile || !chromePath) {
  console.error("usage: WEB_CAPTURE_CHROME_PATH=<chrome> node --import tsx/esm scripts/web-capture-parity.ts <sites.txt> <out.md>");
  process.exit(2);
}
const urls = fs.readFileSync(sitesFile, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const sites: Site[] = [];
for (const url of urls) {
  const site: Site = { url, reasons: [] };
  const r = await run(url, chromePath);
  site.run = r;
  console.log(`${url}: ${r.outcome} ${r.seconds.toFixed(0)}s ${r.view ? JSON.stringify({ ...r.view, csp: r.view.csp.length, external: r.view.external.length }) : (r.viewError ?? r.detail ?? "")}`);
  judge(site);
  console.log(`  -> ${site.verdict} ${site.reasons.join("; ")}`);
  sites.push(site);
  fs.writeFileSync(outFile, report(sites)); // written as it goes, so a long run can be read before it ends
  fs.writeFileSync(`${outFile}.json`, JSON.stringify(sites, null, 2));
}
process.exit(sites.some((s) => s.verdict === "FAIL") ? 1 : 0);
