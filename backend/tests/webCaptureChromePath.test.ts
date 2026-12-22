import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WEB_CAPTURE_CHROME_PATH, resolveWebCaptureChromePath } from "../src/config/env.js";

const yes = () => true;
const no = () => false;

describe("web capture Chrome path", () => {
  it("uses the explicit path first", () => {
    assert.equal(resolveWebCaptureChromePath("/x/chrome", undefined, no), "/x/chrome");
  });
  it("falls back to the install script path when that file exists", () => {
    assert.equal(resolveWebCaptureChromePath(undefined, undefined, yes), DEFAULT_WEB_CAPTURE_CHROME_PATH);
  });
  it("is off when nothing is set and Chrome is not installed", () => {
    assert.equal(resolveWebCaptureChromePath(undefined, undefined, no), null);
  });
  it("WEB_CAPTURE_ENABLED=false or 0 keeps it off even with a path or an install", () => {
    for (const off of ["false", "0"]) {
      assert.equal(resolveWebCaptureChromePath("/x/chrome", off, yes), null);
      assert.equal(resolveWebCaptureChromePath(undefined, off, yes), null);
    }
  });
});
