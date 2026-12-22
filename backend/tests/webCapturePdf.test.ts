import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { createJobTempDir, removeJobTempDir } from "../src/services/bulkJobs.js";
import { printSavedPage } from "../src/services/webCapture/printPdf.js";
import { resolveScanPdfPath } from "../src/services/claimScan.js";
import { pdfText } from "./helpers/pdfText.js";

// Real headless Chrome for Testing (see webCaptureChrome.test.ts for the install).
const chromePath = process.env.WEB_CAPTURE_CHROME_PATH ?? "";

// A saved page as the capture writes it: no page scripts, everything inline. Content a reviewer must see sits behind
// tabs, accordions, a closed <details>, a lazy section and far down the page; a fixed header and a cookie banner float.
const savedPage = (beacon: string) => `<!DOCTYPE html><html><head><title>t</title>
<style>
  body { margin: 0; font: 16px sans-serif }
  .tab-pane { display: none } .tab-pane.active { display: block }
  .collapse:not(.show) { display: none }
  .acc-panel { max-height: 0; overflow: hidden }
  .modal { display: none }
  .lazy { content-visibility: auto; contain-intrinsic-size: 500px }
  @media (max-width: 1200px) { .desktop-nav { display: none } }
  .anim { opacity: 0; animation: fade 1s 60s forwards } @keyframes fade { to { opacity: 1 } }
</style></head><body>
<header style="position:fixed;top:0;left:0;right:0;height:40px;background:#eee">FIXED_HEADER_MARKER</header>
<div id="cookie-banner" style="position:fixed;bottom:0;left:0;right:0">COOKIE_MARKER <button>Accept</button></div>
<aside class="isi-tray" style="position:fixed;bottom:0;left:0;right:0;height:120px;overflow:hidden;background:#fff"><div style="height:600px">ISI tray</div>TRAY_END_MARKER</aside>
<div style="height:60px"></div>
<div role="tablist"><button role="tab" aria-selected="true" aria-controls="p1">One</button><button role="tab" aria-selected="false" aria-controls="p2">Two</button></div>
<div id="p1" role="tabpanel">TAB_ONE_MARKER</div>
<div id="p2" role="tabpanel" hidden>TAB_TWO_MARKER</div>
<div class="tab-content"><div class="tab-pane active">PANE_ONE_MARKER</div><div class="tab-pane">PANE_TWO_MARKER</div></div>
<button aria-expanded="false" aria-controls="acc1">Open</button>
<div id="acc1" class="accordion-collapse collapse">ACCORDION_MARKER</div>
<button aria-expanded="false" aria-controls="acc2">Open</button>
<div id="acc2" class="acc-panel" aria-hidden="true">MAXHEIGHT_MARKER</div>
<details><summary>More</summary>DETAILS_MARKER</details>
<div hidden="until-found">UNTIL_FOUND_MARKER</div>
<div class="modal">MODAL_MARKER</div>
<div class="anim">ANIMATED_MARKER</div>
<nav class="desktop-nav">DESKTOP_NAV_MARKER</nav>
<div style="position:relative;height:30px"><span style="position:absolute;left:1340px">RIGHT_EDGE_MARKER</span></div>
<div style="height:4000px"></div>
<section class="lazy">LAZY_SECTION_MARKER</section>
<img loading="lazy" src="${beacon}" width="10" height="10">
<p>FAR_MARKER</p>
<script>document.body.append("SCRIPT_RAN_MARKER")</script>
<iframe sandbox="allow-scripts" srcdoc="<script>document.write('FRAME_SCRIPT_MARKER')</script>"></iframe>
<img name="getAnimations"><img name="head"><img name="getElementById"><form name="querySelectorAll"></form>
</body></html>`;

let server: http.Server;
let beacon = "";
let hits = 0;
let dir = "";

before(async () => {
  server = http.createServer((_req, res) => { hits++; res.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  beacon = `http://127.0.0.1:${(server.address() as AddressInfo).port}/beacon.gif`;
  dir = await createJobTempDir("web-capture-pdf-test-");
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await removeJobTempDir(dir);
});

describe("PDF of a saved page", { skip: !chromePath && "set WEB_CAPTURE_CHROME_PATH" }, () => {
  let text = "";
  let bytes: Buffer;

  before(async () => {
    const file = path.join(dir, "page.html");
    await fs.promises.writeFile(file, savedPage(beacon));
    const started = Date.now();
    bytes = await printSavedPage(file, { chromePath });
    console.log(`printed in ${Date.now() - started} ms, ${bytes.length} bytes`);
    text = await pdfText(bytes);
  });

  it("is a PDF with real, selectable text", () => {
    assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-");
    assert.ok(text.includes("TAB_ONE_MARKER"), text);
    assert.ok(text.includes("FAR_MARKER"), "content far down the page");
  });

  it("shows content behind tabs, accordions, details and lazy sections", () => {
    for (const m of ["TAB_TWO_MARKER", "PANE_TWO_MARKER", "ACCORDION_MARKER", "MAXHEIGHT_MARKER", "DETAILS_MARKER",
      "UNTIL_FOUND_MARKER", "LAZY_SECTION_MARKER", "ANIMATED_MARKER"]) {
      assert.ok(text.includes(m), `${m} missing`);
    }
  });

  it("lays the 1440 px screen layout out across the page width", () => {
    assert.ok(text.includes("RIGHT_EDGE_MARKER"));
    // Media queries see the desktop width, not the paper's, so the page keeps its desktop layout.
    assert.ok(text.includes("DESKTOP_NAV_MARKER"));
    // The page has A4 proportions, so it prints on A4 at fit-to-page.
    const box = /\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\s*\]/.exec(bytes.toString("latin1"));
    assert.ok(box, "no MediaBox");
    assert.ok(Math.abs(Number(box[2]) / Number(box[1]) - 297 / 210) < 0.01, `page ${box[1]} x ${box[2]}`);
  });

  it("prints a fixed header once, not on every page, and leaves cookie banners and closed modals out", () => {
    assert.equal(text.split("FIXED_HEADER_MARKER").length - 1, 1, "fixed header printed once");
    assert.equal(text.split("TRAY_END_MARKER").length - 1, 1, "a fixed ISI tray is printed once, in full");
    assert.ok(!text.includes("COOKIE_MARKER"));
    assert.ok(!text.includes("MODAL_MARKER"));
  });

  it("runs no page script and fetches nothing", () => {
    assert.ok(!text.includes("SCRIPT_RAN_MARKER"));
    assert.ok(!text.includes("FRAME_SCRIPT_MARKER"), "a script in a sandboxed srcdoc frame ran");
    assert.equal(hits, 0, "a request reached the network");
  });

  it("refuses to print a page that navigated away", async () => {
    const file = path.join(dir, "refresh.html");
    await fs.promises.writeFile(file, `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=http://example.com/"></head><body>STAY</body></html>`);
    await assert.rejects(printSavedPage(file, { chromePath }));
  });

  it("is the rendition the claim scan reads for a captured page", () => {
    const row = {
      id: 1, file_name: "example.com-20261110-1200.html", file_path: "1/2/3.html", watermarked_file_path: null,
      converted_pdf_path: "1/2/3_converted.pdf", conversion_status: "completed", is_locked: 0, storage_provider: "local",
    };
    assert.equal(resolveScanPdfPath(row), "1/2/3_converted.pdf");
  });
});
