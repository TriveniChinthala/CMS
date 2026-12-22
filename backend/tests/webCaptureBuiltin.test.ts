import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import { captureWithChrome, withCaptureChrome, type SaverContext } from "../src/services/webCapture/chromeCapture.js";
import { HTML_CSP } from "../src/lib/htmlSandbox.js";
import { removeJobTempDir } from "../src/services/bulkJobs.js";
import { SCROLL_MAX_MS, SCROLL_MAX_PX, SETTLE_MAX_MS, loadPage, type LoadedPage } from "../src/services/webCapture/builtin/loadPage.js";
import { MAX_CANVASES, preparePage } from "../src/services/webCapture/builtin/preparePage.js";
import { MAX_MEDIA_TOTAL_MB, MAX_RUNTIME_TOTAL_MB, fetchResources } from "../src/services/webCapture/builtin/fetchResources.js";
import { pageScripts } from "../src/services/webCapture/builtin/builtinSaver.js";
import { parseMhtml, partText, type MhtmlArchive } from "../src/services/webCapture/builtin/mhtml.js";

// Real headless Chrome for Testing (see webCaptureChrome.test.ts for the install).
const chromePath = process.env.WEB_CAPTURE_CHROME_PATH ?? "";
// The test site lives on 127.0.0.1, which the egress guard blocks in production.
const allow = (ip: string) => ip === "127.0.0.1";

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
// Bytes after a GIF's trailer are ignored by decoders: two valid images Chrome loads, each with its own marker.
const BELOW_GIF = Buffer.concat([GIF, Buffer.from("BELOW_FOLD_MARKER")]);
const SIDE_GIF = Buffer.concat([GIF, Buffer.from("SIDE_STRIP_MARKER")]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1");

const html = (body: string) => `<!DOCTYPE html><html><head><title>t</title></head><body style="margin:0">${body}</body></html>`;

const pages: Record<string, [string, string | Buffer]> = {
  "/lazy": ["text/html", html(
    `<div style="height:3000px">top</div>` +
    // Script-driven lazy loading: only scrolling it into view loads it.
    `<img id=below data-src=/below.gif width=10 height=10>` +
    `<script>new IntersectionObserver((es, o) => es.forEach((e) => { if (e.isIntersecting) { e.target.src = e.target.dataset.src; o.disconnect(); } })).observe(below)</script>` +
    // Native lazy loading far along a sideways-scrolling strip: page scrolling never reaches it.
    `<div style="overflow-x:auto;white-space:nowrap;width:300px"><div style="display:inline-block;width:6000px;height:10px"></div><img loading=lazy src=/side.gif width=10 height=10></div>`)],
  "/below.gif": ["image/gif", BELOW_GIF],
  "/side.gif": ["image/gif", SIDE_GIF],
  "/canvas": ["text/html", html(
    `<canvas id=c2 width=100 height=50 style="display:block;margin:10px"></canvas>` +
    `<div style="height:1200px"></div>` +
    `<div style="position:relative;padding:20px"><canvas id=gl width=120 height=60 style="display:block;border:3px solid blue"></canvas></div>` +
    `<script>const x = c2.getContext("2d"); x.fillStyle = "red"; x.fillRect(0, 0, 100, 50);` +
    `const g = gl.getContext("webgl"); g.clearColor(0, 1, 0, 1); g.clear(g.COLOR_BUFFER_BIT);</script>`)],
  "/form": ["text/html", html(
    `<input id=i><textarea id=t></textarea><input type=checkbox id=cb><select id=s><option>a</option><option>b</option></select>` +
    `<script>i.value = "typed"; t.value = "typed area"; cb.checked = true; s.value = "b";</script>`)],
  "/shadow": ["text/html", html(
    `<div id=host></div><script>const r = host.attachShadow({ mode: "open" }); r.innerHTML = "<p>SHADOW_TEXT_MARKER</p><span id=inner></span>";` +
    `r.getElementById("inner").attachShadow({ mode: "open" }).innerHTML = "<b>NESTED_SHADOW_MARKER</b>";</script>`)],
  // Wikipedia-style collapsed boxes: a closed <details>, one inside an open shadow root, and a navbox whose rows the
  // `mw-collapsed` class hides by CSS.
  "/collapsed": ["text/html", html(
    `<style>.mw-collapsible.mw-collapsed > tbody > tr:not(:first-child) { display: none; }</style>` +
    `<details id=d><summary>S</summary><p>DETAILS_MARKER</p></details><div id=host></div>` +
    `<table class="navbox mw-collapsible mw-made-collapsible mw-collapsed" id=nb><tbody><tr><th>NAVBOX_TITLE</th></tr><tr><td>NAVBOX_BODY_MARKER</td></tr><tr hidden="until-found"><td>NAVBOX_HIDDEN_MARKER</td></tr></tbody></table>` +
    `<script>host.attachShadow({ mode: "open" }).innerHTML = "<details id=sd><summary>S</summary>SHADOW_DETAILS_MARKER</details>";</script>`)],
  "/busy": ["text/html", html(`<p>BUSY</p><script>setInterval(() => fetch("/ping"), 500)</script>`)],
  "/infinite": ["text/html", html(
    `<div style="height:2000px">start</div><script>let n = 0; addEventListener("scroll", () => {` +
    `if (scrollY + innerHeight >= document.documentElement.scrollHeight - 10) {` +
    `const d = document.createElement("div"); d.className = "more"; d.style.height = "2000px"; d.textContent = "MORE " + ++n; document.body.append(d); } });</script>`)],
  "/doc.pdf": ["application/pdf", PDF],
  "/gl-runtime": ["text/html", html(
    `<canvas id=c2 width=10 height=10></canvas><canvas id=gl width=10 height=10></canvas>` +
    `<script>c2.getContext("2d").fillRect(0, 0, 5, 5); gl.getContext("webgl2").clear(0);` +
    `fetch("/model.bin"); new Image().src = "/tex.png";</script>`)],
  "/only2d": ["text/html", html(
    `<canvas id=c2 width=10 height=10></canvas><canvas id=unused width=10 height=10></canvas>` +
    `<video src=/clip.webm></video><audio><source src="/a.mp3"></audio><script>c2.getContext("2d").fillRect(0, 0, 5, 5);</script>`)],
  "/hop": ["text/html", html(`<script>location.replace("/form")</script>`)],
  // Page-controlled lies: a canvas with a NaN box, and one canvas reported as 1000 huge ones.
  "/nan-canvas": ["text/html", html(
    `<canvas id=bad width=10 height=10></canvas><canvas id=ok width=10 height=10></canvas>` +
    `<script>ok.getContext("2d").fillRect(0, 0, 10, 10); bad.getBoundingClientRect = () => ({ left: NaN, top: NaN, right: NaN, bottom: NaN, width: NaN, height: NaN });</script>`)],
  "/many-canvases": ["text/html", html(
    `<canvas id=c width=10 height=10></canvas><script>const push = Array.prototype.push;` +
    `Array.prototype.push = function (v) { if (v && v.n) { for (let i = 0; i < 1000; i++) push.call(this, { ...v, w: 1440, h: 20000 }); return this.length; } return push.apply(this, arguments); };</script>`)],
  // Page-controlled URL lists: in-page checks are defeated (fake URL class), only the Node check stands.
  "/bad-urls": ["text/html", html(
    `<video src=x data-fake="file:///etc/passwd"></video><video src=x data-fake="https://example.com/v.webm"></video>` +
    `<script>const entries = ["file:///etc/passwd", "javascript:alert(1)", "relative/x", "https://example.com/model.bin"].map((name) => ({ name, initiatorType: "fetch" }));` +
    `performance.getEntriesByType = () => entries; window.URL = class { constructor() { this.protocol = "https:"; } };` +
    `Object.defineProperty(HTMLMediaElement.prototype, "src", { get() { return this.dataset.fake; } });</script>`)],
  "/nuxt": ["text/html", html(`<div id="__nuxt"><p>app</p></div>`)],
  // More resources than Chrome's default timing buffer (250 entries) holds.
  "/many-images": ["text/html", html(Array.from({ length: 400 }, (_, i) => `<img src=/img/${i}.gif width=1 height=1>`).join(""))],
  "/model.bin": ["application/octet-stream", Buffer.from("MODEL")],
  "/tex.png": ["image/gif", GIF],
  "/big-image": ["text/html", html(`<p>BIG</p><img src=/big.bmp>`)],
  "/big.bmp": ["image/bmp", bmp(6 * 1024 * 1024)],
};

/** A valid 24-bit BMP of about `bytes` bytes (Chrome keeps only images it can decode in the snapshot). */
function bmp(bytes: number): Buffer {
  const w = 1024, h = Math.ceil(bytes / (w * 3));
  const head = Buffer.alloc(54);
  head.write("BM");
  head.writeUInt32LE(54 + w * h * 3, 2);
  head.writeUInt32LE(54, 10);
  head.writeUInt32LE(40, 14);
  head.writeInt32LE(w, 18);
  head.writeInt32LE(h, 22);
  head.writeUInt16LE(1, 26);
  head.writeUInt16LE(24, 28);
  return Buffer.concat([head, Buffer.alloc(w * h * 3, 0x7f)]);
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

describe("builtin capture: load and prepare the page", { skip: !chromePath && "set WEB_CAPTURE_CHROME_PATH" }, () => {
  let site = "";
  let server: http.Server;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/ping") return void res.writeHead(204).end();
      if (/^\/img\/\d+\.gif$/.test(req.url ?? "")) return void res.writeHead(200, { "content-type": "image/gif" }).end(GIF);
      if (req.url === "/redirect-blocked-https") return void res.writeHead(302, { location: "https://127.0.0.2/" }).end();
      if (req.url === "/gone") return void res.writeHead(404, { "content-type": "text/html" }).end(html("<h1>404 page</h1>"));
      const page = pages[req.url ?? ""];
      if (!page) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": page[0] }).end(page[1]);
    });
    site = `http://127.0.0.1:${await listen(server)}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  /** Loads (and unless `prepare` is false, prepares) a page of the test site in a fresh capture Chrome. */
  const run = <T>(pagePath: string, fn: (ctx: SaverContext, page: LoadedPage) => Promise<T>, prepare = true) =>
    withCaptureChrome({ chromePath, allow, url: site + pagePath }, async (ctx) => {
      const page = await loadPage(ctx);
      if (prepare) await preparePage(ctx, page);
      return fn(ctx, page);
    });

  const snapshot = async (ctx: SaverContext, page: LoadedPage): Promise<MhtmlArchive> => {
    const { data } = await ctx.browser.send<{ data: string }>("Page.captureSnapshot", { format: "mhtml" }, page.sessionId);
    return parseMhtml(Buffer.from(data, "latin1"));
  };

  const evaluate = async (ctx: SaverContext, page: LoadedPage, expression: string) =>
    (await ctx.browser.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, page.sessionId)).result.value;

  it("loads images below the fold and in a sideways strip", async () => {
    const archive = await run("/lazy", (ctx, page) => snapshot(ctx, page));
    const body = (name: string) => archive.parts.find((p) => p.location === site + name)?.body.toString("latin1") ?? "";
    assert.ok(body("/below.gif").includes("BELOW_FOLD_MARKER"), "image below the fold is in the snapshot");
    assert.ok(body("/side.gif").includes("SIDE_STRIP_MARKER"), "image along the sideways strip is in the snapshot");
  });

  // threejs.org: Node's WebSocket drops the connection on a compressed message over 4 MB (code 1006).
  it("takes a snapshot bigger than 4 MB", async () => {
    const archive = await run("/big-image", (ctx, page) => snapshot(ctx, page));
    assert.equal(archive.parts.find((p) => p.location === site + "/big.bmp")?.body.length, (pages["/big.bmp"][1] as Buffer).length);
  });

  it("turns a 2D and a WebGL canvas into images", async () => {
    const { archive, pixels, boxes } = await run("/canvas", async (ctx, page) => ({
      archive: await snapshot(ctx, page),
      // Centre pixel of each still, and where the WebGL still sits against its canvas's content box.
      pixels: await evaluate(ctx, page, `Promise.all([...document.querySelectorAll("img[data-sciagen-still]")].map(async (img) => {
        await img.decode(); const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
        const x = c.getContext("2d"); x.drawImage(img, 0, 0); return [...x.getImageData(c.width >> 1, c.height >> 1, 1, 1).data.slice(0, 3)];
      }))`),
      boxes: await evaluate(ctx, page, `(() => { const c = document.querySelector("canvas[data-sciagen-canvas]").getBoundingClientRect();
        const i = document.querySelector("canvas[data-sciagen-canvas]").previousElementSibling.getBoundingClientRect();
        return { canvas: [c.left + 3, c.top + 3, c.width - 6, c.height - 6], img: [i.left, i.top, i.width, i.height] }; })()`),
    }));
    const root = partText(archive.root);
    const stills = root.match(/<img\b[^>]*data-sciagen-still[^>]*>/g) ?? [];
    assert.equal(stills.length, 2, root);
    for (const s of stills) assert.match(s, /src="data:image\/png;base64,/);
    assert.match(stills[0]!, /style="display:\s*block;\s*margin:\s*10px;?"/, "the 2D still keeps the canvas's inline display and margin");
    const canvases = root.match(/<canvas\b[^>]*>/g) ?? [];
    assert.equal(canvases.length, 1, "the 2D canvas is gone, the WebGL one stays");
    assert.match(canvases[0]!, /id="gl"/);
    assert.match(canvases[0]!, /data-sciagen-canvas="\d+"/);
    assert.match(canvases[0]!, /visibility: hidden/);
    assert.deepEqual(pixels, [[255, 0, 0], [0, 255, 0]], "the stills show what the canvases drew");
    // Within a pixel: a Windows display scale makes CSS pixels fractional.
    for (let k = 0; k < 4; k++) assert.ok(Math.abs(boxes.img[k] - boxes.canvas[k]) < 1, `still ${boxes.img} vs canvas content box ${boxes.canvas}`);
  });

  it("keeps typed form values", async () => {
    const root = partText((await run("/form", (ctx, page) => snapshot(ctx, page))).root);
    assert.match(root, /<input id="i" value="typed">/);
    assert.match(root, /<textarea id="t">typed area<\/textarea>/);
    assert.match(root, /<input type="checkbox" id="cb" checked="">/);
    assert.match(root, /<option selected="">b<\/option>/);
  });

  it("keeps open shadow DOM content", async () => {
    // Chrome's MHTML writes each shadow root as a declarative template; `shadowmode` is its MHTML-only spelling of
    // `shadowrootmode` (the converter renames it). No second copy from the prepare step.
    const root = partText((await run("/shadow", (ctx, page) => snapshot(ctx, page))).root);
    assert.match(root, /<div id="host"><template shadowmode="open"><p>SHADOW_TEXT_MARKER<\/p>/);
    assert.match(root, /<span id="inner"><template shadowmode="open"><b>NESTED_SHADOW_MARKER<\/b><\/template><\/span>/);
    assert.equal(root.split("SHADOW_TEXT_MARKER").length, 2, "shadow content appears once");
  });

  it("opens details and mw-collapsed boxes", async () => {
    const r = await run("/collapsed", (ctx, page) => evaluate(ctx, page, `({
      details: document.getElementById("d").open,
      shadow: document.getElementById("host").shadowRoot.getElementById("sd").open,
      cls: document.getElementById("nb").className,
      body: [...document.querySelectorAll("#nb td")].every((td) => td.offsetHeight > 0) && document.getElementById("nb").innerText.includes("NAVBOX_HIDDEN_MARKER"),
    })`));
    assert.equal(r.details, true);
    assert.equal(r.shadow, true);
    assert.ok(!r.cls.includes("mw-collapsed") && r.cls.includes("mw-collapsible"), r.cls);
    assert.equal(r.body, true, "the collapsed row is visible");
  });

  it("settles a page that never goes idle", async () => {
    const started = Date.now();
    const root = partText((await run("/busy", (ctx, page) => snapshot(ctx, page))).root);
    const ms = Date.now() - started;
    console.log(`never-idle page loaded and prepared in ${ms} ms`);
    assert.ok(root.includes("BUSY"));
    assert.ok(ms < SETTLE_MAX_MS * 2 + SCROLL_MAX_MS, `took ${ms} ms`);
  });

  it("stops an infinite scroll", async () => {
    const started = Date.now();
    const root = partText((await run("/infinite", (ctx, page) => snapshot(ctx, page))).root);
    const ms = Date.now() - started;
    const blocks = (root.match(/class="more"/g) ?? []).length;
    const height = 2000 + 2000 * blocks;
    console.log(`infinite scroll stopped in ${ms} ms at ${height} px (${blocks} blocks)`);
    assert.ok(blocks > 0, "the page was scrolled");
    assert.ok(height <= SCROLL_MAX_PX + 2000, `${height} px`);
    assert.ok(ms < SETTLE_MAX_MS * 2 + SCROLL_MAX_MS, `took ${ms} ms`);
  });

  it("reports a 404 and a PDF", async () => {
    assert.equal(await run("/gone", async (ctx) => ctx.tab.status, false), 404);
    assert.equal(await run("/doc.pdf", async (ctx) => ctx.tab.contentType, false), "application/pdf");
  });

  it("follows a page that redirects by script at once", async () => {
    assert.equal(await run("/hop", async (ctx) => ctx.tab.url, false), site + "/form");
  });

  it("reports a dead host and a redirect to a blocked address as today", async () => {
    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r)); // nothing listens on this port now
    await assert.rejects(withCaptureChrome({ chromePath, allow, url: `http://127.0.0.1:${port}/` }, loadPage),
      { code: "site_unreachable", message: "The site could not be reached from the server." });
    await assert.rejects(run("/redirect-blocked-https", async () => undefined, false),
      { code: "blocked_address", message: "The page redirected to an address that is not allowed." });
  });

  it("still captures a page whose canvas reports a NaN box", async () => {
    const root = partText((await run("/nan-canvas", (ctx, page) => snapshot(ctx, page))).root);
    assert.match(root, /<canvas id="bad"/, "the canvas with a bad box is left as is");
    assert.equal((root.match(/<img\b[^>]*data-sciagen-still/g) ?? []).length, 1, "the good canvas still gets its still");
  });

  it("takes at most MAX_CANVASES screenshots of a page reporting 1000 canvases", async () => {
    const started = Date.now();
    let shots = 0;
    await withCaptureChrome({ chromePath, allow, url: site + "/many-canvases" }, async (ctx) => {
      const send = ctx.browser.send.bind(ctx.browser);
      ctx.browser = { ...ctx.browser, send: (m: string, p?: object, sid?: string) => { if (m === "Page.captureScreenshot") shots++; return send(m, p, sid); } };
      await preparePage(ctx, await loadPage(ctx));
    });
    const ms = Date.now() - started;
    console.log(`1000 reported canvases: ${shots} screenshots in ${ms} ms`);
    assert.ok(shots <= MAX_CANVASES, `${shots} screenshots`);
    assert.ok(ms < 90_000, `took ${ms} ms`);
  });

  it("keeps only http(s) URLs in the media and run-time lists", async () => {
    const p = await withCaptureChrome({ chromePath, allow, url: site + "/bad-urls" }, async (ctx) => preparePage(ctx, await loadPage(ctx)));
    assert.deepEqual(p.runtimeResources, ["https://example.com/model.bin"]);
    assert.deepEqual(p.media, ["https://example.com/v.webm"]);
  });

  it("lists more run-time loads than Chrome's default timing buffer holds", async () => {
    const p = await withCaptureChrome({ chromePath, allow, url: site + "/many-images" }, async (ctx) => preparePage(ctx, await loadPage(ctx)));
    assert.ok(p.runtimeResources.length >= 400, `${p.runtimeResources.length} entries`);
  });

  it("tells WebGL from 2D and lists run-time loads", async () => {
    await withCaptureChrome({ chromePath, allow }, async (ctx) => {
      const prepared = async (p: string) => {
        ctx.url = site + p;
        return preparePage(ctx, await loadPage(ctx));
      };
      const gl = await prepared("/gl-runtime");
      assert.equal(gl.webgl, true);
      assert.ok(gl.runtimeResources.includes(site + "/model.bin"), gl.runtimeResources.join());
      assert.ok(gl.runtimeResources.includes(site + "/tex.png"), gl.runtimeResources.join());
      assert.equal(gl.hydratedApp, false);
      const flat = await prepared("/only2d");
      assert.equal(flat.webgl, false);
      assert.deepEqual(flat.media.sort(), [site + "/a.mp3", site + "/clip.webm"]);
      assert.equal((await prepared("/nuxt")).hydratedApp, true);
    });
  });
});

// Server-chosen content-types for files whose extension is not in the converter's table.
const TYPED: Record<string, string> = {
  "/noext-html": "text/html",
  "/pic.svg": "image/svg+xml",
  "/feed.xml": "application/atom+xml",
  "/lib.php": "application/javascript",
  "/data.json": "application/json; charset=utf-8",
  "/quoted": 'text/plain"x,y',
  "/spaced": "text/pl ain",
  "/upper": "Application/JSON",
};

describe("builtin capture: fetch media and run-time files", { skip: !chromePath && "set WEB_CAPTURE_CHROME_PATH" }, () => {
  const FILE = Buffer.alloc(300_000, 7);
  const dataUri = (mime: string, b: Buffer) => `data:${mime};base64,${b.toString("base64")}`;
  let site = "";
  let server: http.Server;
  let internal: http.Server;
  let internalPort = 0;
  let internalHits = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? "";
      if (url === "/page") return void res.writeHead(200, { "content-type": "text/html" }).end(html("<p>p</p>"));
      if (url === "/broken.mp4") return void res.writeHead(500, { "content-type": "video/mp4" }).end(FILE);
      if (url === "/status304.mp4") return void res.writeHead(304).end();
      // /delay<ms>-<name>.webm answers after <ms>.
      const delay = /^\/delay(\d+)-/.exec(url);
      if (delay) return void setTimeout(() => { if (!res.destroyed) res.writeHead(200, { "content-type": "video/webm" }).end(FILE); }, Number(delay[1]));
      if (url.endsWith(".webm") || url.endsWith(".mp4")) return void res.writeHead(200, { "content-type": "application/octet-stream" }).end(FILE);
      // Files with a content-type chosen by TYPED.
      const typed = TYPED[url];
      if (typed) return void res.writeHead(200, { "content-type": typed }).end(Buffer.from("BODY"));
      if (url === "/model.glb") return void res.writeHead(200, { "content-type": "text/plain" }).end(Buffer.from("GLB"));
      res.writeHead(404).end();
    });
    site = `http://127.0.0.1:${await listen(server)}`;
    internal = http.createServer((_req, res) => { internalHits++; res.writeHead(200, { "content-type": "video/mp4" }).end(FILE); });
    await new Promise<void>((r) => internal.listen(0, "127.0.0.2", r));
    internalPort = (internal.address() as AddressInfo).port;
  });

  after(async () => {
    for (const s of [server, internal]) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });

  const fetched = (urls: (site: string) => string[], limits?: { maxBytes?: number; maxTotalBytes?: number }) =>
    withCaptureChrome({ chromePath, allow, url: site + "/page" }, async (ctx) => {
      const page = await loadPage(ctx);
      return { map: await fetchResources(ctx, page, urls(site), limits), ctx };
    });

  it("embeds a small video", async () => {
    const { map } = await fetched((s) => [s + "/clip.webm"]);
    assert.ok(map.get(site + "/clip.webm") === dataUri("video/webm", FILE), "same bytes as a webm data URI");
  });

  it("types 3D files by extension, whatever the server says", async () => {
    const { map } = await fetched((s) => [s + "/model.glb"]);
    assert.equal(map.get(site + "/model.glb"), dataUri("model/gltf-binary", Buffer.from("GLB")));
  });

  it("leaves out a file that fails, and does not stop the rest", async () => {
    const { map } = await fetched((s) => [s + "/broken.mp4", s + "/missing.dat", s + "/ok.webm", "ftp://x/y.mp4"]);
    assert.deepEqual([...map.keys()], [site + "/ok.webm"]);
  });

  it("leaves out an answer that is not a 200-range one", async () => {
    const { map } = await fetched((s) => [s + "/status304.mp4", s + "/ok.webm"]);
    assert.deepEqual([...map.keys()], [site + "/ok.webm"]);
  });

  it("never lets the server's content-type make a scriptable or broken data URI", async () => {
    const { map } = await fetched((s) => Object.keys(TYPED).map((p) => s + p));
    const prefix = (p: string) => (map.get(site + p) ?? "absent").split(",")[0];
    const octet = "data:application/octet-stream;base64";
    assert.equal(prefix("/noext-html"), octet);
    assert.equal(prefix("/pic.svg"), octet);
    assert.equal(prefix("/feed.xml"), octet);
    assert.equal(prefix("/lib.php"), octet);
    assert.equal(prefix("/data.json"), "data:application/json;base64");
    assert.equal(prefix("/quoted"), octet);
    assert.equal(prefix("/spaced"), octet);
    assert.equal(prefix("/upper"), "data:application/json;base64", "lower-cased");
  });

  it("leaves out a video over the cap and closes the stream", async () => {
    // ponytail: Chrome 131's loadNetworkResource returns only once the whole body is downloaded, so the connection
    // cannot be ended early from here; what we can show is that the stream is read no further and is closed.
    const calls: string[] = [];
    const map = await withCaptureChrome({ chromePath, allow, url: site + "/page" }, async (ctx) => {
      const page = await loadPage(ctx);
      const send = ctx.browser.send.bind(ctx.browser);
      ctx.browser = { ...ctx.browser, send: (m: string, p?: object, sid?: string) => { if (m.startsWith("IO.")) calls.push(m); return send(m, p, sid); } };
      return fetchResources(ctx, page, [site + "/big.webm"], { maxBytes: 100_000 });
    });
    assert.equal(map.size, 0);
    assert.deepEqual(calls, ["IO.read", "IO.close"], "one read passed the cap, then the stream was closed");
  });

  it("never fetches media at a blocked address", async () => {
    const blocked = `http://127.0.0.2:${internalPort}/v.mp4`;
    const { map, ctx } = await fetched(() => [blocked]);
    assert.equal(map.size, 0);
    assert.equal(internalHits, 0, "the internal server was never contacted");
    assert.ok(ctx.proxy.refused.some((h) => h.includes("127.0.0.2")), ctx.proxy.refused.join());
  });

  it("stops at the total budget", async () => {
    const { map } = await fetched((s) => [s + "/a.webm", s + "/b.webm", s + "/c.webm"], { maxTotalBytes: 700_000 });
    assert.equal(map.size, 2);
  });

  it("skips a file that answers too slowly and carries on", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { map, ms, later } = await withCaptureChrome({ chromePath, allow, url: site + "/page" }, async (ctx) => {
        const page = await loadPage(ctx);
        const t = Date.now();
        const map = await fetchResources(ctx, page, [site + "/delay2000-slow.webm", site + "/ok.webm"], { perFileTimeoutMs: 500 });
        const ms = Date.now() - t;
        const snapshot = [...map.keys()];
        await new Promise((r) => setTimeout(r, 2500)); // the abandoned request answers in here
        return { map, ms, later: [...map.keys()].join() === snapshot.join() };
      });
      console.log(`slow file skipped: fetchResources returned in ${ms} ms`);
      assert.deepEqual([...map.keys()], [site + "/ok.webm"]);
      assert.ok(ms < 1800, `took ${ms} ms`);
      assert.ok(later, "the late answer wrote nothing into the map");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it("stops starting files once the time budget is used up", async () => {
    const attempted: string[] = [];
    const t = Date.now();
    const { map } = await withCaptureChrome({ chromePath, allow, url: site + "/page" }, async (ctx) => {
      const page = await loadPage(ctx);
      const send = ctx.browser.send.bind(ctx.browser);
      ctx.browser = { ...ctx.browser, send: (m: string, p?: object, sid?: string) => { if (m === "Network.loadNetworkResource") attempted.push((p as { url: string }).url); return send(m, p, sid); } };
      return { map: await fetchResources(ctx, page, [1, 2, 3].map((i) => `${site}/delay200-${i}.webm`), { totalTimeMs: 300 }) };
    });
    assert.ok(attempted.length <= 2 && attempted.length >= 1, attempted.join());
    assert.equal(map.size, attempted.length, "every attempted file finished");
    assert.ok(Date.now() - t < 20_000);
  });
});

// Our own WebGL page (no three.js): modules, a fetched model, a texture image, a canvas the script appends, drag to turn.
// Each value it reports ends in "@" + the host it runs on: the saved file keeps the values the capture run wrote.
const MODEL = Buffer.from(new Float32Array(Array.from({ length: 16 }, (_, i) => i + 1)).buffer); // sum 136
const scene: Record<string, [string, string | Buffer]> = {
  "/3d": ["text/html", html(`<div id=stage style="width:200px;height:150px"></div><script type="module" src="/js/main.js"></script>`)],
  "/3d-nuxt": ["text/html", html(`<div id="__nuxt"><div id=stage style="width:200px;height:150px"></div></div><script type="module" src="/js/main.js"></script>`)],
  "/js/main.js": ["text/javascript", `import { draw } from "./scene.js";
import { sum } from "/lib/util.js";
const tex = new Image();
tex.onload = () => { document.body.dataset.tex = "loaded@" + location.host; };
tex.onerror = () => { document.body.dataset.tex = "failed@" + location.host; };
tex.src = "/tex.png";
fetch("/model.bin").then((r) => r.arrayBuffer()).then((buf) => {
  const c = document.createElement("canvas");
  c.width = 200; c.height = 150;
  document.getElementById("stage").append(c);
  const gl = c.getContext("webgl");
  let angle = 0;
  draw(gl, angle);
  document.body.dataset.ready = sum(new Float32Array(buf)) + "@" + location.host;
  c.addEventListener("pointermove", (e) => {
    if (!e.buttons) return;
    angle += e.movementX || 1;
    draw(gl, angle);
    document.body.dataset.angle = String(angle);
  });
}).catch((e) => { document.body.dataset.failed = e.name + "@" + location.host; });`],
  "/js/scene.js": ["text/javascript", `export function draw(gl, angle) {
  gl.clearColor((Math.sin(angle / 20) + 1) / 2, 0.5, (Math.cos(angle / 20) + 1) / 2, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
}`],
  "/lib/util.js": ["text/javascript", `export const sum = (a) => a.reduce((s, x) => s + x, 0);`],
  "/model.bin": ["application/octet-stream", MODEL],
  "/tex.png": ["image/gif", GIF],
};

describe("builtin capture: interactive 3D", { skip: !chromePath && "set WEB_CAPTURE_CHROME_PATH" }, () => {
  /** Captures `pagePath` of a fresh fixture site with the builtin engine, then shuts that site down. */
  const capture = async (pagePath: string, modelStatus = 200) => {
    const server = http.createServer((req, res) => {
      const page = scene[req.url ?? ""];
      if (!page) return void res.writeHead(404).end();
      res.writeHead(req.url === "/model.bin" ? modelStatus : 200, { "content-type": page[0] }).end(page[1]);
    });
    const site = `http://127.0.0.1:${await listen(server)}`;
    try {
      const r = await captureWithChrome(site + pagePath, { chromePath, allow });
      const saved = await fs.promises.readFile(r.filePath, "utf8");
      await removeJobTempDir(r.tempDir);
      return { site, html: saved };
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  };

  /** Opens the saved file in a separate Chrome, served under HTML_CSP by a local file server; fn runs once the page started. */
  const view = async <T>(page: string, fn: (ev: (expr: string) => Promise<any>, input: (p: object) => Promise<unknown>) => Promise<T>) => {
    const requests: string[] = [];
    const files = http.createServer((req, res) => {
      requests.push(req.url ?? "");
      if (req.url !== "/") return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": HTML_CSP }).end(page);
    });
    const url = `http://127.0.0.1:${await listen(files)}/`;
    try {
      const out = await withCaptureChrome({ chromePath, allow }, async (ctx) => {
        const { targetId } = await ctx.browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await ctx.browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
        await ctx.browser.send("Page.enable", {}, sessionId);
        // Records every page error and CSP violation, from the first line of the page on.
        await ctx.browser.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__errors = [];
          addEventListener("error", (e) => { if (e instanceof ErrorEvent) __errors.push(String(e.message)); }, true);
          addEventListener("unhandledrejection", (e) => __errors.push("unhandled: " + e.reason));
          addEventListener("securitypolicyviolation", (e) => __errors.push("csp: " + e.violatedDirective + " " + e.blockedURI));` }, sessionId);
        await ctx.browser.send("Page.navigate", { url }, sessionId);
        const ev = async (expression: string) => {
          const r = await ctx.browser.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        };
        const end = Date.now() + 15_000;
        while (Date.now() < end && !(await ev(`[document.body?.dataset.ready, document.body?.dataset.failed].some((v) => v?.endsWith("@" + location.host)) && document.readyState === "complete"`).catch(() => false))) {
          await new Promise((r) => setTimeout(r, 200));
        }
        await new Promise((r) => setTimeout(r, 500)); // the shim swaps the still two frames after the scene starts
        const result = await fn(ev, (p) => ctx.browser.send("Input.dispatchMouseEvent", p, sessionId));
        return { result, unreachable: [...ctx.proxy.unreachable], refused: [...ctx.proxy.refused] };
      });
      return { ...out, requests, host: new URL(url).host };
    } finally {
      files.closeAllConnections();
      await new Promise((r) => files.close(r));
    }
  };

  const STATE = `(() => {
    const still = document.querySelector("img[data-sciagen-still]");
    const live = [...document.querySelectorAll("#stage canvas")].find((c) => getComputedStyle(c).display !== "none" && getComputedStyle(c).visibility !== "hidden");
    const r = live?.getBoundingClientRect();
    return { webrtc: [typeof RTCPeerConnection, typeof webkitRTCPeerConnection, typeof RTCDataChannel].join(), cspFirstInHead: document.head.firstElementChild?.getAttribute("http-equiv") === "content-security-policy", ready: document.body.dataset.ready, failed: document.body.dataset.failed, tex: document.body.dataset.tex, errors: __errors,
      stillShown: !!still && getComputedStyle(still).display !== "none" && getComputedStyle(still).visibility !== "hidden",
      live: r ? { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width } : null };
  })()`;

  it("a 3D page stays interactive offline", async () => {
    const saved = await capture("/3d");
    const { result, requests, unreachable, refused, host } = await view(saved.html, async (ev, input) => {
      const before = await ev(STATE);
      if (!before.live) return { before };
      const { x, y } = before.live;
      await input({ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 5; i++) await input({ type: "mouseMoved", x: x + i * 10, y, button: "left", buttons: 1 });
      await input({ type: "mouseReleased", x: x + 50, y, button: "left", buttons: 0, clickCount: 1 });
      return { before, angle: await ev("document.body.dataset.angle") };
    });
    const { before } = result;
    assert.equal(before.ready, `136@${host}`, JSON.stringify(before));
    assert.equal(before.webrtc, "undefined,undefined,undefined", "WebRTC, which no CSP covers, is gone");
    assert.equal(before.cspFirstInHead, true, "the saved page's CSP meta is parsed into its head");
    assert.equal(before.tex, `loaded@${host}`, "the texture image came from the saved file");
    assert.ok(before.live && before.live.w > 0, "a live canvas shows");
    assert.equal(before.stillShown, false, "the still image is hidden");
    assert.ok(Number(result.angle) > 0, `a drag turns the scene (angle ${result.angle})`);
    assert.deepEqual(before.errors, []);
    const hop = new URL(saved.site).host;
    assert.deepEqual(requests.filter((u) => u !== "/favicon.ico"), ["/"], "only the saved file was requested");
    assert.ok(![...unreachable, ...refused].some((h) => h.includes(hop)), `nothing went to the dead site: ${unreachable} ${refused}`);
  });

  it("a 3D scene that fails to start still shows its picture", async () => {
    const saved = await capture("/3d", 500);
    const { result, host } = await view(saved.html, (ev) => ev(STATE));
    assert.equal(result.failed, `TypeError@${host}`, "the model fetch failed like an offline request");
    assert.equal(result.stillShown, true, "the still image shows");
    assert.equal(result.live, null, "no live canvas");
    assert.deepEqual(result.errors, [], "no unhandled page error");
  });

  it("a server-rendered app with 3D keeps the still image only", async () => {
    const { html: saved } = await capture("/3d-nuxt");
    assert.equal((saved.match(/<script\b/gi) ?? []).length, 1, "only the viewer helper's script");
    assert.ok(saved.indexOf("<script") > saved.indexOf("Sciagen CMS: shows scroll-reveal"), "and that one is the viewer helper");
    assert.match(saved, /<img\b[^>]*data-sciagen-still="\d+"/);
    assert.doesNotMatch(saved, /importmap|data:text\/javascript/);
  });
});

describe("builtin capture: total byte caps (fake CDP, no Chrome)", () => {
  const MB = 1024 * 1024;
  const fakePage: LoadedPage = { sessionId: "s", frameId: "f", targetId: "t" };
  const fakeCtx = (handlers: Record<string, (p: any) => unknown>, calls: string[]) => ({
    signal: new AbortController().signal,
    browser: { send: async (m: string, p?: any) => { calls.push(m); return handlers[m]?.(p) ?? {}; } },
  }) as unknown as SaverContext;

  it("media has a total cap by default (MAX_MEDIA_TOTAL_MB)", async () => {
    const chunk = Buffer.alloc(512 * 1024, 1).toString("base64");
    let reads = 0;
    const ctx = fakeCtx({
      "Network.loadNetworkResource": () => { reads = 0; return { resource: { success: true, httpStatusCode: 200, stream: "h" } }; },
      "IO.read": () => ({ data: chunk, base64Encoded: true, eof: ++reads === 48 }), // 24 MB a file
    }, []);
    const map = await fetchResources(ctx, fakePage, Array.from({ length: 8 }, (_, i) => `https://example.com/${i}.webm`));
    assert.equal(map.size, Math.floor(MAX_MEDIA_TOTAL_MB / 24));
    assert.ok(map.size < 8);
  });

  it("script files read from Chrome's memory count against MAX_RUNTIME_TOTAL_MB, and nothing is fetched once it is used up", async () => {
    const content = "a".repeat(40 * MB);
    const urls = Array.from({ length: 6 }, (_, i) => ({ url: `https://example.com/${i}.js`, type: "Script" }));
    const calls: string[] = [];
    const ctx = fakeCtx({
      "Runtime.evaluate": () => ({ result: { value: { scripts: [], loaded: [] } } }),
      "Page.getResourceTree": () => ({ frameTree: { frame: { id: "f" }, resources: urls } }),
      "Page.getResourceContent": () => ({ content, base64Encoded: false }),
    }, calls);
    const { files } = await pageScripts(ctx, fakePage);
    const kept = files.reduce((n, f) => n + f.body.length, 0);
    assert.ok(kept <= MAX_RUNTIME_TOTAL_MB * MB, `${kept} bytes kept`);
    assert.equal(files.length, Math.floor(MAX_RUNTIME_TOTAL_MB / 40));
    assert.ok(calls.filter((m) => m === "Page.getResourceContent").length < urls.length, "stops reading once the budget is used up");
    assert.ok(!calls.includes("Network.loadNetworkResource"), "nothing is re-fetched past the budget");
  });
});
