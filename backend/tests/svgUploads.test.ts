import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { detectFileExt, looksLikeSvg } from "../src/services/uploadedFile.js";
import { ALLOWED_EXTENSIONS, EXTENSION_TO_MIME, expectedDetectedExts, tierForExt } from "../src/services/assetStorage.js";
import { SVG_CSP, sandboxSvgResponses } from "../src/lib/svgSandbox.js";

// CMS-248: SVG uploads are accepted, but an SVG is a document that can carry
// script — so only real SVG markup passes, it is never rendered inline by the
// document viewer, and every response serving one is sandboxed.

const svg = (s: string) => Buffer.from(s, "utf8");

describe("SVG uploads — content check", () => {
  it("is allowed, as a download-only (tier 3) type", () => {
    assert.ok(ALLOWED_EXTENSIONS.has("svg"));
    assert.equal(tierForExt("svg"), "tier3");
    assert.equal(EXTENSION_TO_MIME.svg, "image/svg+xml");
    assert.deepEqual([...(expectedDetectedExts("svg") ?? [])], ["svg"]);
  });

  it("recognises real SVG documents, with or without an XML declaration, comments or DOCTYPE", () => {
    for (const doc of [
      `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`,
      `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
      `﻿<?xml version="1.0"?><!-- Generator: Illustrator --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><svg></svg>`,
      `  \n<svg>\n</svg>`,
    ]) {
      assert.equal(looksLikeSvg(svg(doc)), true, doc.slice(0, 40));
    }
  });

  it("rejects things that are not SVG, even when they mention <svg>", () => {
    for (const doc of [
      `<html><body><svg></svg></body></html>`,
      `<?xml version="1.0"?><note>not an image</note>`,
      `just text with <svg> in it`,
      `<svgx></svgx>`,
    ]) {
      assert.equal(looksLikeSvg(svg(doc)), false, doc);
    }
  });

  it("feeds the same upload check every route uses: a .svg must sniff as svg", async () => {
    const good = svg(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>`);
    assert.equal(await detectFileExt({ originalname: "logo.svg", size: good.length, buffer: good }), "svg");
    const html = svg(`<html><script>alert(1)</script></html>`);
    const detected = await detectFileExt({ originalname: "evil.svg", size: html.length, buffer: html });
    assert.equal(expectedDetectedExts("svg")!.has(detected ?? ""), false, "an HTML file renamed .svg is refused");
  });
});

describe("SVG responses are sandboxed", () => {
  let server: http.Server;
  let base: string;
  before(async () => {
    const app = express();
    app.use(sandboxSvgResponses);
    app.get("/svg-header", (_req, res) => { res.setHeader("Content-Type", "image/svg+xml"); res.send("<svg/>"); });
    app.get("/svg-type", (_req, res) => { res.type("image/svg+xml"); res.send("<svg/>"); });
    app.get("/png", (_req, res) => { res.setHeader("Content-Type", "image/png"); res.send(Buffer.alloc(4)); });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  it("adds a script-blocking sandbox policy to any response served as SVG", async () => {
    for (const route of ["/svg-header", "/svg-type"]) {
      const res = await fetch(base + route);
      assert.equal(res.headers.get("content-security-policy"), SVG_CSP, route);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    }
    assert.match(SVG_CSP, /\bsandbox\b/);
    assert.match(SVG_CSP, /default-src 'none'/);
  });

  it("leaves every other response alone", async () => {
    const res = await fetch(`${base}/png`);
    assert.equal(res.headers.get("content-security-policy"), null);
  });
});
