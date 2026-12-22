import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { captureWithChrome, chromeEnv, removeStaleCaptureDirs, savedPageUrl, assertSavedPageAllowed, assertSavedPageIsContent, classifyCaptureFailure } from "../src/services/webCapture/chromeCapture.js";
import { BULK_JOB_TEMP_ROOT, removeJobTempDir } from "../src/services/bulkJobs.js";
import { viewerHelper, addViewerHelper } from "../src/services/webCapture/viewerHelper.js";
import { MAX_MESSAGE_BYTES, connectCdp } from "../src/services/webCapture/cdp.js";
import crypto from "node:crypto";

// Real headless Chrome for Testing. Local install:
//   npx @puppeteer/browsers install chrome@131.0.6778.204 --path <dir>
// then set WEB_CAPTURE_CHROME_PATH to the chrome binary it reports.
const chromePath = process.env.WEB_CAPTURE_CHROME_PATH ?? "";
// The test site lives on 127.0.0.1, which the egress guard blocks in
// production; this test-only override lets exactly that address through.
const allow = (ip: string) => ip === "127.0.0.1";

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

async function listen(server: http.Server, host = "127.0.0.1"): Promise<number> {
  await new Promise<void>((r) => server.listen(0, host, r));
  return (server.address() as AddressInfo).port;
}

function captureDirs(): string[] {
  try {
    return fs.readdirSync(BULK_JOB_TEMP_ROOT).filter((d) => d.startsWith("web-capture-"));
  } catch {
    return [];
  }
}

/** Command lines of running Chrome processes started for a capture (whole tree, renderers included). */
function captureChromeProcesses(): string[] {
  const out =
    process.platform === "win32"
      ? execFileSync("powershell.exe", ["-NoProfile", "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | ForEach-Object { $_.CommandLine }"], { encoding: "utf8" })
      : execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
  // Only this run's temp root: a dev server on the same machine may be capturing too.
  return out.split(/\r?\n/).filter((l) => l.includes(path.join(BULK_JOB_TEMP_ROOT, "web-capture-")));
}

describe("Chrome environment", () => {
  it("passes none of the server's environment through to Chrome", () => {
    const env = chromeEnv(path.join(os.tmpdir(), "web-capture-x"));
    assert.ok(process.env.SESSION_SECRET && process.env.DATABASE_URL, "test env has secrets to leak");
    assert.equal(env.SESSION_SECRET, undefined);
    assert.equal(env.DATABASE_URL, undefined);
    const allowed = ["PATH", "HOME", "TMPDIR", "LANG", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA"];
    assert.deepEqual(Object.keys(env).filter((k) => !allowed.includes(k)), []);
    assert.ok(env.HOME!.startsWith(path.join(os.tmpdir(), "web-capture-x")));
  });
});

describe("boot cleanup", () => {
  it("removes leftover web-capture-* dirs and nothing else", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-capture-boot-test-"));
    try {
      fs.mkdirSync(path.join(root, "web-capture-abc", "profile"), { recursive: true });
      fs.writeFileSync(path.join(root, "web-capture-abc", "profile", "Preferences"), "{}");
      fs.mkdirSync(path.join(root, "job-xyz"));
      assert.equal(await removeStaleCaptureDirs(root), 1);
      assert.deepEqual(fs.readdirSync(root), ["job-xyz"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("is a no-op when the temp root does not exist", async () => {
    assert.equal(await removeStaleCaptureDirs(path.join(os.tmpdir(), `no-such-root-${process.pid}`)), 0);
  });
});

describe("saved page address check", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-capture-header-test-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, html: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, html);
    return f;
  };
  const header = (url: string) => `<!DOCTYPE html> <html><!--
 Page saved by Sciagen CMS 
 url: ${url} 
 saved date: Fri Oct 16 2026 10:32:00 GMT+0000
--><head></head></html>`;
  const pub = async () => [{ address: "8.8.8.8", family: 4 }];

  it("reads the page address from the saved-page header only", async () => {
    assert.equal(await savedPageUrl(file("a.html", header("https://x.example/p?q=1"))), "https://x.example/p?q=1");
    assert.equal(await savedPageUrl(file("b.html", "<html><body>no header</body></html>")), null);
    // Past the first 8 KB is page content, not the header.
    assert.equal(await savedPageUrl(file("c.html", "<html>" + " ".repeat(9000) + header("https://x.example/"))), null);
  });

  it("ignores a look-alike header comment inside the page", async () => {
    const fake = "<!--\n Page saved by Sciagen CMS \n url: https://example.com \n saved date: x\n-->";
    const real = header("https://real.example/").replace("<head></head>", `<head></head><body><p>hi</p>${fake}</body>`);
    assert.equal(await savedPageUrl(file("d.html", real)), "https://real.example/");
    // Only the fake, after an element: no header at all.
    assert.equal(await savedPageUrl(file("e.html", `<!DOCTYPE html><html><head></head><body>${fake}</body></html>`)), null);
    assert.equal(await savedPageUrl(file("f.html", `<html lang="en"><body></body>${fake}</html>`)), null);
  });

  it("does not let an <html> attribute value smuggle in a fake header", async () => {
    const realHeader = "<!--\n Page saved by Sciagen CMS \n url: https://real.example/ \n saved date: x\n-->";
    const fakeInner = "><!-- Page saved by Sciagen CMS \n url: http://evil/ -->";
    assert.equal(await savedPageUrl(file("g.html", `<html data-a="${fakeInner}">${realHeader}<head></head></html>`)), "https://real.example/");
    assert.equal(await savedPageUrl(file("h.html", `<html data-a='${fakeInner}'>${realHeader}<head></head></html>`)), "https://real.example/");
    // Smuggled header with no real one behind it: no header at all.
    assert.equal(await savedPageUrl(file("i.html", `<html data-a="${fakeInner}"><head></head></html>`)), null);
    // Same for a quoted doctype identifier.
    assert.equal(await savedPageUrl(file("j.html", `<!DOCTYPE html PUBLIC "${fakeInner}">${realHeader}`)), "https://real.example/");
    // Ordinary attribute shapes still parse.
    assert.equal(await savedPageUrl(file("k.html", `<html lang=en class=x>${realHeader}`)), "https://real.example/");
    assert.equal(await savedPageUrl(file("l.html", `<html lang="en" data-b='x y' hidden />${realHeader}`)), "https://real.example/");
  });

  it("accepts a public page and rejects blocked, error or headerless saves", async () => {
    await assertSavedPageAllowed(file("ok.html", header("https://x.example/")), { lookup: pub });
    for (const url of ["http://169.254.169.254/latest/", "http://127.0.0.1:3000/api/", "file:///etc/passwd", "https://x.example:8443/"])
      await assert.rejects(assertSavedPageAllowed(file("bad.html", header(url)), { lookup: pub }), { code: "blocked_address" }, url);
    await assert.rejects(assertSavedPageAllowed(file("err.html", header("chrome-error://chromewebdata/")), {}), { code: "site_unreachable" });
    await assert.rejects(assertSavedPageAllowed(file("none.html", "<html></html>"), {}), { code: "site_unreachable" });
  });
});

describe("pop-up helper", () => {
  it("goes before the last </body>, or at the end when there is none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viewer-helper-"));
    try {
      const withBody = path.join(dir, "a.html");
      fs.writeFileSync(withBody, "<html><body><p>x</p></body></html><!-- </body> in a comment --></body>");
      const size = await addViewerHelper(withBody, "https://example.com/a</script>");
      const out = fs.readFileSync(withBody, "utf8");
      assert.equal(out, `<html><body><p>x</p></body></html><!-- </body> in a comment -->${viewerHelper("https://example.com/a</script>")}</body>`);
      assert.ok(!out.includes("a</script>"), "the address cannot close the script tag");
      assert.equal(size, Buffer.byteLength(out));
      const bare = path.join(dir, "b.html");
      fs.writeFileSync(bare, "<p>no body tag</p>");
      await addViewerHelper(bare, "https://example.com/");
      assert.equal(fs.readFileSync(bare, "utf8"), "<p>no body tag</p>" + viewerHelper("https://example.com/"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("saved page is the page asked for", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-content-"));
  const save = (html: string) => { const f = path.join(dir, `${Math.random()}.html`); fs.writeFileSync(f, html); return f; };
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("refuses bot checks, error pages and PDFs; accepts the page", async () => {
    for (const html of [
      "<title>Just a moment...</title><iframe id=cf-chl-widget-x></iframe>",
      "<html><head><title>Attention Required! | Cloudflare</title></head></html>",
      "<h1>Access Denied</h1><p>Reference #18.1 https://errors.edgesuite.net/18.1</p>",
      "<p>Request unsuccessful. Incapsula incident ID: 123-456</p>",
    ]) await assert.rejects(assertSavedPageIsContent(save(html), 200), { code: "blocked_by_site" }, html);
    await assert.rejects(assertSavedPageIsContent(save("<h1>Not found</h1>"), 404), { code: "page_error", message: /HTTP 404/ });
    await assert.rejects(assertSavedPageIsContent(save("<iframe type=application/pdf></iframe>"), 200, "application/pdf"), { code: "not_a_web_page" });
    await assertSavedPageIsContent(save("<title>Three moments</title><p>Just a moment in history</p>"), 200, "text/html");
    await assertSavedPageIsContent(save("<p>status never seen</p>"), 0);
    // vendor scripts injected into ordinary pages are not a bot check
    await assertSavedPageIsContent(save("<p>Real page</p><script src=/cdn-cgi/challenge-platform/scripts/jsd/main.js></script><script src=/_Incapsula_Resource?SWJIYLWA=1></script>"), 200);
  });
});

describe("capture failure classification", () => {
  const SAVE_FAILED = { code: "capture_failed", message: "The page could not be saved.", status: 502 };
  const UNREACHABLE = { code: "site_unreachable", message: "The site could not be reached from the server.", status: 502 };
  const BLOCKED = { code: "blocked_address", message: "The page redirected to an address that is not allowed.", status: 400 };
  const check = (tab: Parameters<typeof classifyCaptureFailure>[0], refused: string[], want: object) => {
    const e = classifyCaptureFailure(tab, refused);
    assert.deepEqual({ code: e.code, message: e.message, status: e.status }, want);
  };

  it("reports Chrome's error page as unreachable, or blocked when the proxy refused that hop", () => {
    const err = { frameUrl: "chrome-error://chromewebdata/", failedUrl: "https://10.0.0.1/x" };
    check(err, [], UNREACHABLE);
    check(err, ["10.0.0.1:443"], BLOCKED);
    check({ frameUrl: "chrome-error://chromewebdata/", failedUrl: "file:///C:/secret.css" }, ["file:443"], UNREACHABLE);
  });

  it("reports a tab that never got a page as unreachable", () => {
    check({ frameUrl: "about:blank", failedUrl: "https://x.example/" }, [], UNREACHABLE);
    check({ frameUrl: "", failedUrl: "https://x.example/" }, [], UNREACHABLE);
  });

  it("reports anything else (or no capture tab) with fixed copy", () => {
    check({ frameUrl: "https://x.example/", failedUrl: "https://x.example/" }, [], SAVE_FAILED);
    check(null, [], SAVE_FAILED);
  });
});

describe("web capture with headless Chrome", { skip: !chromePath && "set WEB_CAPTURE_CHROME_PATH" }, () => {
  let site = "";
  let internalPort = 0;
  let internalHits = 0;
  let framePort = 0;
  const servers: http.Server[] = [];
  // A local server file a captured page must never be able to embed.
  const fileMarker = `LOCAL_FILE_MARKER_${process.pid}_${Date.now()}`;
  const fileContent = `body{--leak:"${fileMarker}"}`;
  const secretPath = path.join(os.tmpdir(), `web-capture-secret-${process.pid}.txt`);
  const secretUrl = pathToFileURL(secretPath).href;

  before(async () => {
    fs.writeFileSync(secretPath, fileContent);
    const internal = http.createServer((_req, res) => {
      internalHits++;
      res.writeHead(200, { "content-type": "image/png" }).end("SECRET_MARKER");
    });
    servers.push(internal);
    internalPort = await listen(internal, "127.0.0.2");

    // A second origin (other port): an embedded player or map.
    const frameServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end("<!DOCTYPE html><html><body><p>CROSS_ORIGIN_FRAME_MARKER</p></body></html>");
    });
    servers.push(frameServer);
    framePort = await listen(frameServer);

    const pages: Record<string, [string, string | Buffer]> = {
      "/frame-host": ["text/html", "<!DOCTYPE html><html><head><title>Frame test</title></head><body><p>FRAME_HOST_MARKER</p>" +
        `<iframe src="http://127.0.0.1:${framePort}/frame"></iframe></body></html>`],
      "/gated": ["text/html", "<!DOCTYPE html><html><head><title>Gated</title><style>body{overflow:hidden}</style></head><body>" +
        "<p>BEHIND_GATE_MARKER</p><div style=\"position:fixed;top:0;left:0;width:100%;height:100%;background:#000;z-index:99\">GATE_MARKER</div></body></html>"],
      "/shadow": ["text/html", "<!DOCTYPE html><html><head><title>Shadow</title></head><body><div id=host></div>" +
        "<script>host.attachShadow({ mode: 'open' }).innerHTML = '<p>SHADOW_TEXT_MARKER</p>'</script></body></html>"],
      "/": ["text/html", "<!DOCTYPE html><html><head><title>Capture test</title></head><body><h1>Visible</h1>" +
        "<img src=/anim.gif><video src=/clip.webm controls></video>" +
        "<div style=display:none>HIDDEN_TEXT_MARKER</div></body></html>"],
      "/anim.gif": ["image/gif", GIF],
      "/clip.webm": ["video/webm", Buffer.from("VIDEO_MARKER")],
      "/leak": ["text/html", "<!DOCTYPE html><html><head><title>Leak test</title></head><body><p>LEAK_PAGE_MARKER</p>" +
        `<img src="http://127.0.0.2:${internalPort}/secret.png"><iframe src="http://169.254.169.254/"></iframe></body></html>`],
      "/file-leak": ["text/html", "<!DOCTYPE html><html><head><title>File leak test</title>" +
        `<link rel=stylesheet href="${secretUrl}"><style>@import url(${secretUrl});</style>` +
        `<link rel=icon href="${secretUrl}"><style>.bg{background:url(${secretUrl})}</style>` +
        `<script src="${secretUrl}"></script></head><body><p class=bg>FILE_PAGE_MARKER</p>` +
        `<img src="${secretUrl}"><iframe src="${secretUrl}"></iframe></body></html>`],
      // The popup lands on Chrome's error page; it must not be taken for the capture tab.
      "/popup": ["text/html", "<!DOCTYPE html><html><head><title>Popup test</title></head><body><p>POPUP_PAGE_MARKER</p>" +
        "<script>addEventListener('load', () => window.open('http://127.0.0.1:1/'))</script></body></html>"],
    };
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect-blocked") return void res.writeHead(302, { location: `http://127.0.0.2:${internalPort}/` }).end();
      if (req.url === "/redirect-blocked-https") return void res.writeHead(302, { location: "https://127.0.0.2/" }).end();
      if (req.url === "/redirect-file") return void res.writeHead(302, { location: secretUrl }).end();
      if (req.url === "/gone") return void res.writeHead(404, { "content-type": "text/html" }).end("<!DOCTYPE html><title>Not here</title><h1>404 page</h1>");
      if (req.url === "/slow") {
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<!DOCTYPE html><html><body><p>still loading"); // never ended
        return;
      }
      const page = pages[req.url ?? ""];
      if (!page) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": page[0] }).end(page[1]);
    });
    servers.push(server);
    site = `http://127.0.0.1:${await listen(server)}`;
  });

  after(async () => {
    fs.rmSync(secretPath, { force: true });
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });

  it("captures a page into one self-contained HTML file", async () => {
    const r = await captureWithChrome(site + "/", { chromePath, allow });
    try {
      const html = fs.readFileSync(r.filePath, "utf8");
      assert.ok(html.includes("HIDDEN_TEXT_MARKER"));
      assert.ok(html.includes("data:video/webm;base64," + Buffer.from("VIDEO_MARKER").toString("base64")));
      assert.ok(html.includes("data:image/gif;base64,"));
      assert.equal(r.bytes, fs.statSync(r.filePath).size);
      assert.ok(html.includes(viewerHelper(site + "/")), "pop-up helper added, with the page address");
      assert.ok(r.filePath.endsWith(".html"));
      assert.equal(await savedPageUrl(r.filePath), site + "/", "the saved-page header names the page");
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  it("inlines a cross-origin iframe and leaves nothing live", async () => {
    const r = await captureWithChrome(site + "/frame-host", { chromePath, allow });
    try {
      const html = fs.readFileSync(r.filePath, "utf8");
      assert.ok(html.includes("FRAME_HOST_MARKER"));
      // The frame is written as a data:text/html iframe.
      const src = /<iframe\b[^>]*?\ssrc="(data:text\/html[^"]*)"/i.exec(html)?.[1];
      assert.ok(src, "the frame is a data:text/html iframe");
      const framed = Buffer.from(src.split(",")[1], "base64").toString("utf8");
      assert.ok(framed.includes("CROSS_ORIGIN_FRAME_MARKER"), "the frame's text is inside it");
      assert.ok(!html.includes(`127.0.0.1:${framePort}`), "no URL of the frame's origin is left");
      assert.ok(!framed.includes(`127.0.0.1:${framePort}`), "nor inside the frame's own document");
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  it("saves a gated page that still opens", async () => {
    const r = await captureWithChrome(site + "/gated", { chromePath, allow });
    try {
      const html = fs.readFileSync(r.filePath, "utf8");
      assert.ok(html.includes("GATE_MARKER") && html.includes("BEHIND_GATE_MARKER"));
      assert.ok(html.includes(viewerHelper(site + "/gated")), "the viewer helper that lets the reader past the gate is there");
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  it("keeps a shadow root as declarative shadow DOM", async () => {
    const r = await captureWithChrome(site + "/shadow", { chromePath, allow });
    try {
      const html = fs.readFileSync(r.filePath, "utf8");
      assert.ok(html.includes("SHADOW_TEXT_MARKER"));
      assert.match(html, /<template\s[^>]*shadowrootmode/);
      assert.doesNotMatch(html, /\sshadowmode=/);
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  it("refuses a page the site answered with an error status, and keeps no file", async () => {
    const dirsBefore = captureDirs();
    await assert.rejects(captureWithChrome(site + "/gone", { chromePath, allow }), { code: "page_error", message: /HTTP 404/ });
    assert.deepEqual(captureDirs().filter((d) => !dirsBefore.includes(d)), [], "temp dir (and file) removed");
  });

  it("does not pull internal responses into a capture", async () => {
    const r = await captureWithChrome(site + "/leak", { chromePath, allow });
    try {
      const html = fs.readFileSync(r.filePath, "utf8");
      assert.ok(html.includes("LEAK_PAGE_MARKER"));
      assert.ok(!html.includes("SECRET_MARKER"));
      assert.equal(internalHits, 0, "the internal server must never be reached");
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  it("does not embed local files the page points at", async () => {
    const r = await captureWithChrome(site + "/file-leak", { chromePath, allow });
    try {
      const html = fs.readFileSync(r.filePath, "utf8");
      assert.ok(html.includes("FILE_PAGE_MARKER"));
      assert.ok(!html.includes(fileMarker), "file text must not be embedded");
      assert.ok(!html.includes(Buffer.from(fileContent).toString("base64")), "file bytes must not be embedded as base64");
      assert.ok(!html.includes(Buffer.from(fileMarker).toString("base64")), "marker must not be embedded as base64");
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  it("captures a page that opens a popup to an unreachable address", async () => {
    // Headless Chrome blocks gesture-less popups; let this one through.
    const r = await captureWithChrome(site + "/popup", { chromePath, allow, chromeArgs: ["--disable-popup-blocking"] });
    try {
      assert.ok(fs.readFileSync(r.filePath, "utf8").includes("POPUP_PAGE_MARKER"));
    } finally {
      await removeJobTempDir(r.tempDir);
    }
  });

  // Fast failures: each must reject well inside the 180 s capture timeout.
  const FAST_MS = 20_000;

  it("rejects a page that redirects to a blocked address, and keeps no file", async () => {
    const dirsBefore = captureDirs();
    const started = Date.now();
    await assert.rejects(captureWithChrome(site + "/redirect-blocked", { chromePath, allow }), {
      code: "blocked_address",
      message: "The page redirected to an address that is not allowed.",
    });
    const ms = Date.now() - started;
    console.log(`redirect to blocked address rejected in ${ms} ms`);
    assert.ok(ms < FAST_MS, `took ${ms} ms`);
    assert.equal(internalHits, 0, "the internal server must never be reached");
    assert.deepEqual(captureDirs().filter((d) => !dirsBefore.includes(d)), [], "temp dir (and file) removed");
  });

  it("rejects a redirect to a blocked https address (refused tunnel, Chrome error page) quickly", async () => {
    const started = Date.now();
    await assert.rejects(captureWithChrome(site + "/redirect-blocked-https", { chromePath, allow }), {
      code: "blocked_address",
      message: "The page redirected to an address that is not allowed.",
    });
    const ms = Date.now() - started;
    console.log(`redirect to blocked https address rejected in ${ms} ms`);
    assert.ok(ms < FAST_MS, `took ${ms} ms`);
  });

  it("rejects a page that redirects to a file:// URL quickly", async () => {
    const started = Date.now();
    // Deterministic: never capture_failed, and never raw CDP / JS error text.
    await assert.rejects(captureWithChrome(site + "/redirect-file", { chromePath, allow }), (e: { code?: string; message?: string }) => {
      assert.ok(e.code === "blocked_address" || e.code === "site_unreachable", `code ${e.code}: ${e.message}`);
      assert.ok(!/TypeError|Cannot read/.test(e.message ?? ""), e.message);
      return true;
    });
    const ms = Date.now() - started;
    console.log(`redirect to file:// rejected in ${ms} ms`);
    assert.ok(ms < FAST_MS, `took ${ms} ms`);
  });

  it("reports a dead host as site_unreachable quickly", async () => {
    const closed = http.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r)); // nothing listens on this port now
    const started = Date.now();
    await assert.rejects(captureWithChrome(`http://127.0.0.1:${port}/`, { chromePath, allow }), {
      code: "site_unreachable",
      message: "The site could not be reached from the server.",
      status: 502,
    });
    const ms = Date.now() - started;
    console.log(`dead host rejected in ${ms} ms`);
    assert.ok(ms < FAST_MS, `took ${ms} ms`);
  });

  it("kills Chrome and cleans up on timeout", async () => {
    const dirsBefore = captureDirs();
    await assert.rejects(captureWithChrome(site + "/slow", { chromePath, timeoutMs: 5000, allow }), {
      code: "capture_timeout",
      message: "The page took too long to save.",
    });
    assert.deepEqual(captureDirs().filter((d) => !dirsBefore.includes(d)), [], "temp dir removed");
    assert.deepEqual(captureChromeProcesses(), [], "no Chrome process left running");
  });

  it("stops at once when aborted (server shutdown)", async () => {
    const dirsBefore = captureDirs();
    const controller = new AbortController();
    const started = Date.now();
    const capture = captureWithChrome(site + "/slow", { chromePath, allow, signal: controller.signal });
    setTimeout(() => controller.abort(), 3000); // Chrome is up and loading the page by now
    await assert.rejects(capture, { code: "capture_aborted", status: 503, message: "The capture was stopped because the server restarted." });
    assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
    assert.deepEqual(captureDirs().filter((d) => !dirsBefore.includes(d)), [], "temp dir removed");
    assert.deepEqual(captureChromeProcesses(), [], "no Chrome process left running");
  });

  it("reports a missing Chrome binary", async () => {
    const dirsBefore = captureDirs();
    await assert.rejects(captureWithChrome("https://example.com/", { chromePath: "/nope/chrome" }), { code: "chrome_unavailable" });
    assert.deepEqual(captureDirs().filter((d) => !dirsBefore.includes(d)), [], "temp dir removed");
  });
});

// The CDP client's own WebSocket (cdp.ts) against a fake server: no Chrome needed.
describe("CDP client WebSocket", () => {
  const srvFrame = (op: number, payload: Buffer, { fin = true, rsv = 0, len = payload.length, mask = false } = {}) => {
    const head = len < 126 ? Buffer.from([0, len]) : len < 65536 ? Buffer.from([0, 126, len >> 8, len & 255]) : Buffer.alloc(10);
    if (len >= 65536) { head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    head[0] = (fin ? 0x80 : 0) | rsv | op;
    if (mask) head[1] |= 0x80;
    return Buffer.concat([head, mask ? Buffer.alloc(4) : Buffer.alloc(0), payload]);
  };
  // Client frames, unmasked; every one must carry the mask bit.
  const reader = (onFrame: (op: number, p: Buffer) => void) => {
    let buf = Buffer.alloc(0);
    return (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      for (;;) {
        if (buf.length < 2) return;
        assert.ok(buf[1] & 0x80, "client frame masked");
        let len = buf[1] & 0x7f, at = 2;
        if (len === 126) [len, at] = [buf.readUInt16BE(2), 4];
        else if (len === 127) [len, at] = [Number(buf.readBigUInt64BE(2)), 10];
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4);
        onFrame(buf[0] & 0x0f, Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i & 3])));
        buf = buf.subarray(at + 4 + len);
      }
    };
  };
  let pongs = 0;
  let server: http.Server;
  let base = "";
  const socks = new Set<import("node:stream").Duplex>(); // upgraded sockets: closeAllConnections does not see them
  before(async () => {
    server = http.createServer();
    server.on("upgrade", (req, sock) => {
      socks.add(sock);
      assert.equal(req.headers["sec-websocket-extensions"], undefined, "no extension offered");
      const accept = req.url === "/bad-accept" ? "nope" : crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const ext = req.url === "/extension" ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : "";
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${ext}\r\n`);
      sock.on("error", () => undefined);
      sock.on("data", reader(async (op, p) => {
        if (op === 10) return void pongs++;
        if (op !== 1) return;
        const { id, method, params } = JSON.parse(p.toString());
        const reply = (result: unknown) => Buffer.from(JSON.stringify({ id, result }));
        if (method === "echo") sock.write(srvFrame(1, reply({ v: "x".repeat(params.n) })));
        if (method === "utf8") sock.write(srvFrame(1, reply({ v: "é".repeat(1000) })));
        if (method === "frag-bytes") {
          // A ping, then one message in three fragments with a ping between them, one byte per write.
          const msg = reply({ v: "fragmented-€" });
          const all = Buffer.concat([srvFrame(9, Buffer.from("hi")), srvFrame(1, msg.subarray(0, 5), { fin: false }), srvFrame(0, msg.subarray(5, 9), { fin: false }),
            srvFrame(9, Buffer.alloc(0)), srvFrame(0, msg.subarray(9))]);
          for (const byte of all) { sock.write(Buffer.from([byte])); await new Promise((r) => setImmediate(r)); }
        }
        if (method === "two-in-one") sock.write(Buffer.concat([srvFrame(1, Buffer.from(JSON.stringify({ method: "event" }))), srvFrame(1, reply("ok"))]));
        if (method === "die") sock.destroy();
        // Close frame, TCP left open: pending calls must still end.
        if (method === "close") sock.write(srvFrame(8, Buffer.from([0x03, 0xe8])));
        // Headers only: the client must give up before buffering anything.
        if (method === "over-cap") sock.write(srvFrame(1, Buffer.alloc(0), { len: MAX_MESSAGE_BYTES + 1 }));
        if (method === "over-cap-fragments") sock.write(Buffer.concat([srvFrame(1, Buffer.from("[1,"), { fin: false }), srvFrame(0, Buffer.alloc(0), { len: MAX_MESSAGE_BYTES - 1 })]));
        if (method === "masked") sock.write(srvFrame(1, reply("x"), { mask: true }));
        if (method === "rsv") sock.write(srvFrame(1, reply("x"), { rsv: 0x40 }));
        if (method === "binary-fragments") sock.write(Buffer.concat([srvFrame(2, Buffer.from("{"), { fin: false }), srvFrame(0, Buffer.from("}"))]));
        if (method === "not-json") sock.write(srvFrame(1, Buffer.from("not json")));
      }));
    });
    base = `ws://127.0.0.1:${await listen(server)}`;
  });
  after(() => { for (const s of socks) s.destroy(); server.close(); });

  it("reads 7, 16 and 64-bit lengths, UTF-8, fragments split to single bytes, and answers pings", async () => {
    const cdp = await connectCdp(`${base}/ok`);
    try {
      for (const n of [10, 1000, 70_000, 5 * 1024 * 1024]) assert.equal((await cdp.send<{ v: string }>("echo", { n })).v.length, n);
      assert.equal((await cdp.send<{ v: string }>("utf8")).v, "é".repeat(1000));
      pongs = 0;
      assert.equal((await cdp.send<{ v: string }>("frag-bytes")).v, "fragmented-€");
      assert.equal(await cdp.send("two-in-one"), "ok");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(pongs, 2, "one pong per ping");
    } finally { cdp.close(); }
  });

  it("fails pending and later calls when the server drops the connection or sends a close frame", async () => {
    const cdp = await connectCdp(`${base}/ok`);
    await assert.rejects(cdp.send("die"), /CDP connection closed/);
    await assert.rejects(cdp.send("echo", { n: 1 }), /CDP connection closed/);
    const cdp2 = await connectCdp(`${base}/ok`);
    await assert.rejects(cdp2.send("close"), /CDP connection closed/);
  });

  for (const method of ["over-cap", "over-cap-fragments", "masked", "rsv", "binary-fragments", "not-json"]) {
    it(`drops the connection on a bad frame: ${method}`, async () => {
      const cdp = await connectCdp(`${base}/ok`);
      await assert.rejects(cdp.send(method), /CDP connection closed/);
    });
  }

  it("refuses a bad handshake and any address but a loopback ws: one", async () => {
    await assert.rejects(connectCdp(`${base}/bad-accept`), /CDP connection to .* failed/);
    await assert.rejects(connectCdp(`${base}/extension`), /CDP connection to .* failed/);
    await assert.rejects(connectCdp("ws://127.0.0.1:1/x"), /CDP connection to .* failed/);
    for (const url of ["ws://example.com/x", "wss://127.0.0.1/x", "http://127.0.0.1/x", "ws://10.0.0.1/x"]) {
      await assert.rejects(connectCdp(url), /CDP connection to .* failed/, url);
    }
  });
});
