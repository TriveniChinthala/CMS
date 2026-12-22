import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import helmet from "helmet";
import { HTML_CSP, sandboxHtmlResponses } from "../src/lib/htmlSandbox.js";

// Every text/html response the API serves is content (uploaded or captured
// pages, exports), never app UI, so it is sandboxed: script may run inside
// the page, but never with the app's origin.
describe("HTML responses are sandboxed", () => {
  let server: http.Server;
  let base: string;
  before(async () => {
    const app = express();
    app.use(helmet());
    app.use(sandboxHtmlResponses);
    app.get("/html-header", (_req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.send("<p/>"); });
    app.get("/html-type", (_req, res) => { res.type("html"); res.send("<p/>"); });
    app.get("/json", (_req, res) => { res.json({}); });
    for (const p of ["/api/docs", "/api/docs/", "/api/v1/docs/index.html", "/api/docsx", "/api/documents/1/docs"])
      app.get(p, (_req, res) => { res.type("html"); res.send("<p/>"); });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  it("adds the sandbox policy and nosniff to any text/html response, replacing helmet's policy", async () => {
    for (const route of ["/html-header", "/html-type"]) {
      const res = await fetch(base + route);
      assert.equal(res.headers.get("content-security-policy"), HTML_CSP, route);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    }
    assert.match(HTML_CSP, /^sandbox allow-scripts allow-popups;/);
    assert.doesNotMatch(HTML_CSP, /allow-same-origin/);
    assert.match(HTML_CSP, /connect-src data: blob:;/);
  });

  it("leaves the Swagger UI pages under /api/docs and /api/v1/docs alone, but not look-alike paths", async () => {
    for (const route of ["/api/docs", "/api/docs/", "/api/v1/docs/index.html"]) {
      const res = await fetch(base + route);
      assert.notEqual(res.headers.get("content-security-policy"), HTML_CSP, route);
      assert.doesNotMatch(res.headers.get("content-security-policy") ?? "", /sandbox/, route);
    }
    for (const route of ["/api/docsx", "/api/documents/1/docs"]) {
      const res = await fetch(base + route);
      assert.equal(res.headers.get("content-security-policy"), HTML_CSP, route);
    }
  });

  it("leaves non-HTML responses alone", async () => {
    const res = await fetch(base + "/json");
    assert.notEqual(res.headers.get("content-security-policy"), HTML_CSP);
  });
});
