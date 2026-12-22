import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = (rel: string) =>
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../frontend/src", rel), "utf8");

describe("public document viewer: routing and service worker", () => {
  it("answers /v/<token>, and a link cut off at /v, with the viewer instead of a blank page", () => {
    const app = src("App.tsx");
    assert.ok(app.includes('<Route path="/v/:token" element={<EmailDocumentView />} />'));
    assert.ok(app.includes('<Route path="/v" element={<EmailDocumentView />} />'), "a missing token shows 'no longer available'");
    assert.ok(app.includes('<Route path="*" element={<NotFound />} />'), "an unknown address shows a page, never a blank screen");
    assert.ok(app.indexOf('path="*"') > app.indexOf('path="/superadmin"'), "the catch-all is last");
  });

  it("locates the service worker from the app's root, not from the page being shown", () => {
    const pwa = src("lib/pwa.ts");
    assert.ok(pwa.includes("import.meta.env.BASE_URL"), "the deployment's base path");
    assert.ok(!/new URL\([^)]*document\.baseURI/.test(pwa), "document.baseURI is the page address: /v/<token>/sw.js is not the worker");
    assert.ok(pwa.includes('new URL("sw.js", appBase())'));
  });

  it("does not look up a session for a doctor opening a document link", () => {
    const auth = src("context/AuthContext.tsx");
    const guard = auth.indexOf("^\\/v(\\/|$)/.test(window.location.pathname)");
    assert.ok(guard > 0 && guard < auth.indexOf('fetch("/api/auth/me"'), "the public viewer skips /api/auth/me");
  });

  it("does not register a service worker on the doctor's view-only page", () => {
    const pwa = src("lib/pwa.ts");
    assert.ok(pwa.includes("if (isPublicViewerPage()) return null;"));
    assert.ok(/\^\\\/v\(\\\/\|\$\)/.test(pwa), "paths /v and /v/…");
  });
});
