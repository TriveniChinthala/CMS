import "./helpers/loadTestEnv.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MhtmlParseError, parseMhtml, partText, type MhtmlArchive } from "../src/services/webCapture/builtin/mhtml.js";
import { MAX_CLEANUP_ROUNDS, mhtmlToHtml } from "../src/services/webCapture/builtin/mhtmlToHtml.js";
import { savedPageUrl } from "../src/services/webCapture/chromeCapture.js";
import { BLINK_BOUNDARY, PNG_1PX, blinkMhtml, wordMht } from "./helpers/mhtmlFixtures.js";

const PAGE_URL = "https://example.com/a";
const SAVED_AT = new Date("2026-11-02T10:20:30.000Z");
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src data:; script-src 'unsafe-inline'";
const HEADER = `<!--\n Page saved by Sciagen CMS\n url: ${PAGE_URL}\n saved date: ${SAVED_AT.toISOString()}\n-->\n`;
const conv = (archive: MhtmlArchive, opts: { media?: Map<string, string>; maxChars?: number } = {}) =>
  mhtmlToHtml(archive, { pageUrl: PAGE_URL, savedAt: SAVED_AT, ...opts });
const decodeDataUri = (uri: string) =>
  Buffer.from(uri.slice(uri.indexOf("base64,") + 7), "base64").toString("utf8");


describe("parseMhtml", () => {
  it("reads a Chrome/Edge (Blink) web archive", () => {
    const a = parseMhtml(blinkMhtml());
    assert.equal(a.root.contentType, "text/html");
    assert.equal(a.root.location, "https://example.com/");
    assert.match(partText(a.root), /Glycomet® launch/, "UTF-8 text decoded from quoted-printable");
    assert.match(partText(a.root), /Glycomet reduces HbA1c/, "soft line breaks rejoined");
    assert.equal(a.parts.length, 4);
    assert.deepEqual(a.parts.find((p) => p.location === "https://example.com/logo.png")!.body, PNG_1PX);
    assert.match(partText(a.parts.find((p) => p.contentType === "text/css")!), /url\("bg\.png"\)/);
  });

  it("reads a Word Single File Web Page (.mht) in its own charset", () => {
    const a = parseMhtml(wordMht());
    assert.equal(a.root.charset, "windows-1252");
    assert.match(partText(a.root), /Café claim text/);
    assert.ok(a.parts[1]!.location!.endsWith("leaflet_files/image001.png"));
  });

  it("tolerates a missing closing boundary (a truncated save)", () => {
    const full = blinkMhtml().toString("latin1");
    const cut = Buffer.from(full.slice(0, full.lastIndexOf(`--${BLINK_BOUNDARY}--`)), "latin1");
    assert.match(partText(parseMhtml(cut).root), /Glycomet reduces HbA1c/);
  });

  it("drops parts a browser extension added to the save", () => {
    const ext = (location: string) => ({
      headers: ["Content-Type: image/png", "Content-Transfer-Encoding: base64", `Content-Location: ${location}`],
      body: PNG_1PX.toString("base64"),
    });
    const a = parseMhtml(blinkMhtml({ extraParts: [
      ext("chrome-extension://abcdef/_favicon/?pageUrl=https%3A%2F%2Fprivate.example%2F"),
      ext("moz-extension://1234/icon.png"),
      ext("Safari-Web-Extension://xyz/icon.png"),
    ] }));
    assert.equal(a.parts.length, 4);
    assert.ok(a.parts.every((p) => !/extension:/i.test(p.location ?? "")));
  });

  it("refuses files that are not web archives", () => {
    const notArchives = [
      Buffer.from("<html><body>just a page</body></html>"),
      Buffer.from(["MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=x", "", "--x", "Content-Type: text/plain", "", "hi", "--x--"].join("\r\n")),
      Buffer.from(["MIME-Version: 1.0", "Content-Type: multipart/related; boundary=x", "", "--x", "Content-Type: image/png", "Content-Transfer-Encoding: base64", "", PNG_1PX.toString("base64"), "--x--"].join("\r\n")),
    ];
    for (const buf of notArchives) assert.throws(() => parseMhtml(buf), MhtmlParseError);
  });
});


describe("mhtmlToHtml", () => {
  it("inlines every packed resource and removes scripts", () => {
    const html = conv(parseMhtml(blinkMhtml()));
    assert.doesNotMatch(html, /<script/i);
    assert.match(html, /<img src="data:image\/png;base64,/);
    assert.doesNotMatch(html, /src="https:\/\/example\.com\/logo\.png"/);
    const css = /href="(data:text\/css[^"]+)"/.exec(html)?.[1];
    assert.ok(css, "the stylesheet is inlined");
    assert.match(decodeDataUri(css!), /url\(data:image\/png;base64,/,
      "the stylesheet's own images are inlined, resolved against the stylesheet's address");
  });

  it("resolves Word's relative file paths and decodes its charset", () => {
    const html = conv(parseMhtml(wordMht()));
    assert.match(html, /Café claim text/);
    assert.match(html, /<img src="data:image\/png;base64,/);
  });

  it("leaves references to things not in the archive alone (the sandbox CSP blocks them)", () => {
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<img src="https://other.example/x.png"><img srcset="https://example.com/logo.png 1x, https://missing.example/y.png 2x">`,
    })));
    assert.match(html, /src="https:\/\/other\.example\/x\.png"/);
    assert.match(html, /srcset="data:image\/png;base64,[^ ]+ 1x, https:\/\/missing\.example\/y\.png 2x"/);
  });

  it("inlines frames saved as separate parts", () => {
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<iframe src="cid:frame-2@mhtml.blink"></iframe>`,
      extraParts: [{
        headers: ["Content-Type: text/html", "Content-ID: <frame-2@mhtml.blink>", "Content-Transfer-Encoding: quoted-printable"],
        body: "<p>Inside the frame</p>",
      }],
    })));
    const frame = /<iframe src="(data:text\/html;charset=utf-8;base64,[^"]+)"/.exec(html)?.[1];
    assert.ok(frame);
    assert.match(decodeDataUri(frame!), /Inside the frame/);
  });

  it("rewrites url() in style attributes, including &quot; quoting", () => {
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<div style="background:url(&quot;https://example.com/bg.png&quot;)">x</div>`,
    })));
    assert.match(html, /style="background:url\(data:image\/png;base64,/);
  });

  it("returns instead of recursing forever when stylesheets import each other", () => {
    const css = (name: string, body: string) => ({
      headers: ["Content-Type: text/css", "Content-Transfer-Encoding: quoted-printable", `Content-Location: https://example.com/${name}`],
      body,
    });
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<link rel="stylesheet" href="https://example.com/a.css"><link rel="stylesheet" href="https://example.com/a2.css">`,
      extraParts: [
        css("a.css", `@import "a.css";\nh2 { color: red; }`),
        css("a2.css", `@import "b2.css";`),
        css("b2.css", `@import "a2.css";`),
      ],
    })));
    const sheets = [...html.matchAll(/href="(data:text\/css[^"]+)"/g)].map((m) => decodeDataUri(m[1]));
    assert.ok(sheets.some((s) => /h2 \{ color: red; \}/.test(s)), "a.css is inlined");
    assert.ok(sheets.some((s) => /@import url\(data:text\/css/.test(s)), "a2.css inlines b2.css");
  });

  it("strips scripts that are nested, unclosed, or differently cased", () => {
    for (const bodyHtml of [
      `<p>a</p><scr<script></script>ipt>alert(1)</script>`,
      `<p>a</p><script>alert(1)`,
      `<SCRIPT type="x" >1</SCRIPT >`,
    ]) {
      const html = conv(parseMhtml(blinkMhtml({ bodyHtml })));
      assert.doesNotMatch(html, /<script/i, bodyHtml);
    }
  });

  it("drops inline event handlers and neutralizes javascript: URLs", () => {
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<img src="x.png" onerror="alert(1)"><a href=" JavaScript:alert(1)">l</a>`,
    })));
    assert.doesNotMatch(html, /onerror/i);
    assert.doesNotMatch(html, /javascript:/i);
  });

  it("leaves a single-quoted style attribute without url() byte-identical", () => {
    const style = `style='font-family:&quot;Arial&quot;;color:red'`;
    const html = conv(parseMhtml(blinkMhtml({ bodyHtml: `<p ${style}>x</p>` })));
    assert.ok(html.includes(`<p ${style}>x</p>`));
  });
});

describe("mhtmlToHtml on unclosed tags (linear time)", () => {
  const archiveOf = (html: string) => {
    const root = { contentType: "text/html", charset: "utf-8", location: null, contentId: null, body: Buffer.from(html, "utf8") };
    return { root, parts: [root] };
  };
  const MB = (s: string) => s.repeat(Math.ceil(1_000_000 / s.length));
  const cases: Record<string, string> = Object.fromEntries(
    ["<script ", "<link ", "<style>", "<style ", "<base ", "<head ", "<!doctype ", "<a target=", "<button formtarget ", "<b ", "<img src=\"", "<p style=\"", "<a href=\"javascript:", "<i onclick=\""]
      .map((opener) => [opener, MB(opener)]),
  );
  cases["<style> + url("] = `<style>${MB("url(")}`;
  cases["<p style=url("] = `<p style="${MB("url(")}">`;
  cases["<template shadowrootmode> + extension"] = MB(`<template shadowrootmode="open">chrome-extension://`);
  cases["shadow template open/close pairs"] = MB(`<template shadowmode="open">chrome-extension://</template>`);
  for (const [opener, html] of Object.entries(cases)) {
    it(`finishes 1 MB of ${JSON.stringify(opener)} with no closers in under 2 s`, () => {
      const t0 = performance.now();
      conv(archiveOf(html));
      const ms = performance.now() - t0;
      assert.ok(ms < 2000, `${opener}: took ${Math.round(ms)} ms`);
    });
  }
});

describe("mhtmlToHtml on an unclosed url( followed by whitespace (linear time)", () => {
  const SPACES = " ".repeat(1_000_000);
  const part = (contentType: string, location: string | null, text: string) =>
    ({ contentType, charset: "utf-8", location, contentId: null, body: Buffer.from(text, "utf8") });
  const timed = (root: ReturnType<typeof part>, parts = [root]) => {
    const t0 = performance.now();
    conv({ root, parts });
    return performance.now() - t0;
  };
  it("<style>url( + 1 MB of spaces finishes in under 2 s", () => {
    const ms = timed(part("text/html", null, `<style>url(${SPACES}`));
    assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
  });
  it("style=\"url( + 1 MB of spaces\" finishes in under 2 s", () => {
    const ms = timed(part("text/html", null, `<p style="url(${SPACES}">x</p>`));
    assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
  });
  it("url(\" + 1 MB of spaces inside an unclosed quote finishes in under 2 s", () => {
    const ms = timed(part("text/html", null, `<style>url("${SPACES}`));
    assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
  });
  it("a packed text/css part of url( + 1 MB of spaces finishes in under 2 s", () => {
    const css = part("text/css", "https://example.com/a.css", `url(${SPACES}`);
    const root = part("text/html", "https://example.com/", `<link rel="stylesheet" href="https://example.com/a.css">`);
    const ms = timed(root, [root, css]);
    assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
  });
});

describe("mhtmlToHtml output cap", () => {
  it("refuses a page whose repeated references would blow past the cap", () => {
    const archive = parseMhtml(blinkMhtml({ bodyHtml: `<img src="https://example.com/logo.png">`.repeat(200) }));
    assert.throws(() => conv(archive, { maxChars: 10_000 }),
      (e: unknown) => e instanceof MhtmlParseError && e.message === "the page is too large to save");
    assert.doesNotThrow(() => conv(archive, { maxChars: 1_000_000 }));
  });
});

describe("mhtmlToHtml tag clean-up", () => {
  const preview = (bodyHtml: string) => conv(parseMhtml(blinkMhtml({ bodyHtml })));

  it("strips handlers and javascript: inside tags only, never from visible text", () => {
    const html = preview(`<p>Take one = two tablets</p><p>See href=javascript:x for details</p>`
      + `<img src=x onerror=alert(1)><img alt="a>b" onload="alert(2)"><svg/onload=alert(3)>`);
    assert.ok(html.includes("<p>Take one = two tablets</p>"), html);
    assert.ok(html.includes("<p>See href=javascript:x for details</p>"), html);
    assert.doesNotMatch(html, /onerror|onload/i);
    assert.match(html, /<img src=x>/);
  });

  it("removes a browser extension's shadow-root template and keeps the page's own", () => {
    for (const attr of ["shadowrootmode", "shadowroot", "shadowmode"]) {
      const html = preview(`<p>Page copy</p><template shadowrootmode="open"><p>Legit shadow content</p></template>`
        + `<div><template ${attr}="open"><div id="floating-button"><img src="chrome-extension://abc/icon.png"></div>`
        + `<template shadowrootmode="open"><span>nested</span></template>`
        + `<a class="bookmark-link" href="https://private.example/">My bookmark</a></template></div><p>After</p>`);
      assert.match(html, /<template shadowrootmode="open"><p>Legit shadow content<\/p><\/template>/, attr);
      assert.doesNotMatch(html, /chrome-extension|My bookmark|floating-button|nested/, attr);
      assert.match(html, /<div><\/div><p>After<\/p>/, attr);
    }
  });

  it("renames Chrome's MHTML-only shadowmode to shadowrootmode so the shadow root renders when saved", () => {
    const html = preview(`<div><template shadowmode="open"><p>Shadow copy</p><template shadowmode="closed"><b>nested</b></template></template></div>`
      + `<p>text shadowmode="x" stays</p>`);
    assert.match(html, /<template shadowrootmode="open"><p>Shadow copy<\/p><template shadowrootmode="closed"><b>nested<\/b><\/template><\/template>/);
    assert.doesNotMatch(html, /<template[^>]*\sshadowmode/);
    assert.ok(html.includes('text shadowmode="x" stays'), html);
  });

  it("converts many <template tags with an unclosed quote in linear time", () => {
    const started = Date.now();
    preview("<template ".repeat(40_000) + "'");
    const ms = Date.now() - started;
    assert.ok(ms < 1000, `took ${ms} ms`);
  });

  it("drops every link/form target and the page's own <base>", () => {
    const html = preview(`<a href="https://x.test/" target="_self">Self</a><a href="https://y.test/" target="frame1">Named</a>`
      + `<a href="https://z.test/" TARGET=_top>Top</a><a href="https://w.test/" target>Bare</a>`
      + `<map><area href="https://m.test/" target="_parent"></map><form action="https://f.test/" target="_top"><button formtarget="_self">Go</button>`
      + `<input type="submit" formtarget=_top></form><base target="_self" href="https://evil.test/"><p data-target="keep">text target=x</p>`);
    assert.equal(html.match(/target\s*=/gi)?.length, 2, html); // data-target and the visible text
    assert.doesNotMatch(html, /<base\b/i);
    assert.match(html, /<p data-target="keep">text target=x<\/p>/);
    assert.doesNotMatch(html, /formtarget|evil\.test/i);
    assert.match(html, /<a href="https:\/\/w\.test\/">Bare<\/a>/);
  });

  it("puts the CSP before all of the page's markup (the parser moves it into the head), and keeps the page's own doctype", () => {
    const root = (html: string) => ({ contentType: "text/html", charset: "utf-8", location: "https://x.test/", contentId: null, body: Buffer.from(html) });
    const page = (html: string) => { const r = root(html); return conv({ root: r, parts: [r] }); };
    const csp = (rest: string) => `<meta http-equiv="content-security-policy" content="${CSP}">${rest}`;
    assert.ok(page(`<!DOCTYPE html><p><a href="/a" target="_self">A</a></p>`).endsWith(`${HEADER}${csp(`<p><a href="/a">A</a></p>`)}`));
    assert.ok(page(`<p>No doctype</p>`).endsWith(`${HEADER}${csp("<p>No doctype</p>")}`));
    assert.ok(page(`<html><HEAD lang="en"><title>t</title></HEAD></html>`).endsWith(`${HEADER}${csp(`<html><HEAD lang="en"><title>t</title></HEAD></html>`)}`));
    // A "<head" in a comment or an attribute before the real head must not take the CSP with it.
    assert.ok(page(`<!-- <head> --><html><head></head><body>x</body></html>`).endsWith(`${HEADER}${csp(`<!-- <head> --><html><head></head><body>x</body></html>`)}`));
    assert.ok(page(`<html data-x="<head>"><head></head><body>x</body></html>`).endsWith(`${HEADER}${csp(`<html data-x="<head>"><head></head><body>x</body></html>`)}`));
    assert.ok(page(`<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN"><p>x</p>`).startsWith(`<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN">\n<!--`));
  });

  it("removes meta refresh and resource-hint links", () => {
    const html = preview([
      `<meta http-equiv="refresh" content="0;url=https://evil.example/">`,
      `<META HTTP-EQUIV='Refresh' CONTENT='5'>`,
      `<meta http-equiv=refresh content=1>`,
      ...["preconnect", "dns-prefetch", "prefetch", "preload", "prerender", "modulepreload"]
        .map((rel) => `<link rel="${rel}" href="https://hint.example/${rel}">`),
      `<LINK REL=PreLoad href=https://hint.example/upper>`,
      `<meta charset="utf-8"><p>kept</p>`,
    ].join(""));
    assert.doesNotMatch(html, /refresh/i);
    assert.doesNotMatch(html, /hint\.example/);
    assert.match(html, /<meta charset="utf-8"><p>kept<\/p>/);
    assert.match(html, /<link rel="stylesheet" href="data:text\/css/, "ordinary stylesheet links stay");
  });
});

describe("mhtmlToHtml output", () => {
  it("writes the provenance header and savedPageUrl reads it", async () => {
    const html = conv(parseMhtml(blinkMhtml()));
    assert.ok(html.startsWith(`<!DOCTYPE html>\n${HEADER}`), html.slice(0, 200));
    assert.ok(html.includes(`-->\n<meta http-equiv="content-security-policy" content="${CSP}">`));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mhtml-"));
    try {
      const file = path.join(dir, "page.html");
      fs.writeFileSync(file, html);
      assert.equal(await savedPageUrl(file), PAGE_URL);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("embeds media from the map", () => {
    const uri = "data:video/mp4;base64,AAAA";
    const poster = "data:image/png;base64,BBBB";
    const media = new Map([["https://x/v.mp4", uri], ["https://example.com/rel.webm", "data:video/webm;base64,CCCC"], ["https://x/p.png", poster]]);
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<video src="https://x/v.mp4" poster="https://x/p.png"></video><audio><source src="/rel.webm"></audio><video src="https://x/other.mp4"></video>`,
    })), { media });
    assert.match(html, /<video src="data:video\/mp4;base64,AAAA" poster="data:image\/png;base64,BBBB">/);
    assert.match(html, /<source src="data:video\/webm;base64,CCCC">/);
    assert.match(html, /<video src="https:\/\/x\/other\.mp4">/, "a reference not in the map stays as written");
  });

  it("keeps a windows-1252 page's characters", () => {
    const b = "XBOUNDARY";
    const page = Buffer.concat([
      Buffer.from(`<html><head><meta charset="windows-1252"><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"></head><body><p>`),
      Buffer.from([0xe9, 0x80]),
      Buffer.from("</p></body></html>"),
    ]);
    const mht = Buffer.from([
      "MIME-Version: 1.0", `Content-Type: multipart/related; boundary="${b}"`, "",
      `--${b}`, "Content-Type: text/html; charset=windows-1252", "Content-Transfer-Encoding: base64", "Content-Location: https://example.com/", "",
      page.toString("base64"), `--${b}--`, "",
    ].join("\r\n"), "latin1");
    const html = conv(parseMhtml(mht));
    assert.match(html, /<p>é€<\/p>/);
    assert.doesNotMatch(html, /windows-1252/i, "the saved file is UTF-8, so no legacy charset is declared");
    assert.equal(Buffer.from(html, "utf8").includes(Buffer.from("é€", "utf8")), true);
  });

  it("removes every script and meta refresh", () => {
    const html = conv(parseMhtml(blinkMhtml({
      bodyHtml: `<meta http-equiv="refresh" content="0;url=https://evil.example/"><script src="https://example.com/a.js"></script><p onclick="x()">t</p><script type="module">import("y")</script>`,
    })));
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /http-equiv=["']?refresh/i);
    assert.doesNotMatch(html, /onclick/i);
  });
});

describe("mhtmlToHtml keeps page script out", () => {
  const preview = (bodyHtml: string, extraParts: { headers: string[]; body: string }[] = []) =>
    conv(parseMhtml(blinkMhtml({ bodyHtml, extraParts })));
  const attrOf = (html: string, tag: string, attr: string) =>
    new RegExp(`<${tag}\\b[^>]*?\\s${attr}="([^"]*)"`, "i").exec(html)?.[1];
  const decodeDoc = (uri: string) => decodeDataUri(uri).replace(/&amp;/g, "&");
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const SCRIPTY = `<p>hi</p><script>parent.x=1</script><img src=x onerror=alert(1)><a href="javascript:alert(2)">l</a>`;
  const assertNoScript = (s: string, label = "") => {
    assert.doesNotMatch(s, /<script|onerror|javascript:/i, label + s);
  };

  describe("page-written data: documents in frame contexts", () => {
    it("cleans data:text/html in iframe, frame, object and embed (percent-encoded and base64)", () => {
      const pct = `data:text/html,${encodeURIComponent(SCRIPTY)}`;
      const b = `data:text/html;base64,${b64(SCRIPTY)}`;
      const html = preview(`<iframe src="${pct}"></iframe><iframe src="${b}"></iframe><frame src="${pct}"><object data="${b}"></object><embed src="${pct}">`);
      assert.doesNotMatch(html, /data:text\/html,|data:text\/html;base64,/i, "page-written documents are re-encoded");
      for (const [tag, attr] of [["iframe", "src"], ["frame", "src"], ["object", "data"], ["embed", "src"]] as const) {
        const uri = attrOf(html, tag, attr)!;
        assert.ok(uri.startsWith("data:text/html"), `${tag}: ${uri}`);
        const doc = decodeDoc(uri);
        assert.match(doc, /<p>hi<\/p>/, tag);
        assertNoScript(doc, tag);
      }
      const frames = [...html.matchAll(/<iframe\b[^>]*?\ssrc="([^"]*)"/gi)].map((m) => m[1]!);
      assert.equal(frames.length, 2);
      for (const f of frames) assertNoScript(decodeDoc(f));
    });

    it("cleans data:application/xhtml+xml and turns other document types into about:blank", () => {
      const xhtml = `data:application/xhtml+xml;charset=utf-8,${encodeURIComponent(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>x</p>${SCRIPTY}</body></html>`)}`;
      const svg = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)}`;
      const html = preview(`<iframe src="${xhtml}"></iframe><iframe src="${svg}"></iframe><iframe src="data:text/xml,%3Cx/%3E"></iframe>`
        + `<iframe src="data:application/x-weird,abc"></iframe><object data="${svg}"></object><iframe src="data:text/html,%3Cp%3Eempty%3C/p%3E"></iframe>`);
      const srcs = [...html.matchAll(/<iframe\b[^>]*?\ssrc="([^"]*)"/gi)].map((m) => m[1]!);
      assert.equal(srcs.length, 5);
      assert.ok(srcs[0]!.startsWith("data:text/html"), srcs[0]);
      assert.match(decodeDoc(srcs[0]!), /<p>x<\/p>/);
      assertNoScript(decodeDoc(srcs[0]!));
      assert.deepEqual(srcs.slice(1, 4), ["about:blank", "about:blank", "about:blank"]);
      assert.ok(srcs[4]!.startsWith("data:text/html"));
      assert.equal(attrOf(html, "object", "data"), "about:blank");
      assert.doesNotMatch(html, /svg\+xml|<script/i);
    });

    it("caps nesting and leaves data: in img, source and CSS alone", () => {
      let doc = "<p>core</p><script>alert(1)</script>";
      for (let i = 0; i < 6; i++) doc = `<iframe src="data:text/html;base64,${b64(doc)}"></iframe>`;
      const html = preview(doc + `<img src="data:image/svg+xml,%3Csvg/%3E"><style>p{background:url(data:image/png;base64,AAAA)}</style>`);
      let uri = attrOf(html, "iframe", "src");
      let depth = 0;
      while (uri && uri.startsWith("data:text/html")) {
        depth++;
        const inner = decodeDoc(uri);
        assert.doesNotMatch(inner, /<script/i, `level ${depth}`);
        uri = attrOf(inner, "iframe", "src");
      }
      assert.equal(uri, "about:blank", "the first frame past the cap is blank");
      assert.ok(depth >= 1 && depth <= 4, `depth ${depth}`);
      assert.match(html, /<img src="data:image\/svg\+xml,%3Csvg\/%3E">/);
      assert.match(html, /url\(data:image\/png;base64,AAAA\)/);
    });
  });

  it("rewrites srcdoc (entity-encoded) as a page", () => {
    const html = preview(`<iframe srcdoc="&lt;p&gt;hi &amp;amp; bye&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&lt;a href=&quot;javascript:alert(3)&quot;&gt;l&lt;/a&gt;"></iframe>`
      + `<iframe srcdoc='&#60;SCRIPT&#62;alert(4)&#60;/SCRIPT&#62;ok'></iframe>`);
    const docs = [...html.matchAll(/\ssrcdoc=(["'])(.*?)\1/g)].map((m) => m[2]!);
    assert.equal(docs.length, 2);
    for (const d of docs) {
      assert.doesNotMatch(d, /<|>/, "the value stays attribute-safe");
      const decoded = d.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
      assertNoScript(decoded);
    }
    assert.match(docs[0]!, /hi &amp;amp; bye/);
    assert.match(docs[1]!, /ok/);
  });

  it("does not embed svg or xml archive parts into a frame context, but still into img and CSS", () => {
    const part = (type: string, loc: string, body: string) => ({
      headers: [`Content-Type: ${type}`, "Content-Transfer-Encoding: base64", `Content-Location: ${loc}`], body: b64(body),
    });
    const html = preview(
      `<iframe src="https://example.com/a.svg"></iframe><object data="/a.svg"></object><embed src="/a.xml"><iframe src="/x.xhtml"></iframe>`
      + `<img src="/a.svg"><div style="background:url(/a.svg)"></div>`,
      [
        part("image/svg+xml", "https://example.com/a.svg", `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`),
        part("text/xml", "https://example.com/a.xml", `<x/>`),
        part("application/xhtml+xml", "https://example.com/x.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>x</p>${SCRIPTY}</body></html>`),
      ],
    );
    const frames = [...html.matchAll(/<iframe\b[^>]*?\ssrc="([^"]*)"/gi)].map((m) => m[1]!);
    assert.equal(frames[0], "about:blank");
    assert.equal(attrOf(html, "object", "data"), "about:blank");
    assert.equal(attrOf(html, "embed", "src"), "about:blank");
    assert.ok(frames[1]!.startsWith("data:text/html"), frames[1]);
    assert.match(decodeDoc(frames[1]!), /<p>x<\/p>/);
    assertNoScript(decodeDoc(frames[1]!));
    assert.match(html, /<img src="data:image\/svg\+xml;base64,/);
    assert.match(html, /url\(data:image\/svg\+xml;base64,/);
  });

  describe("event handlers", () => {
    it("removes handlers whose removal would glue text into a new one", () => {
      const html = preview(`<img src=x on/onerror=""error=alert(1)><img src=x on/onerror=""on/onerror=""error=alert(2)>`
        + `<p ONCLICK = "a" onmouseover='b'  onload=c>t</p><svg><a/onclick=x/onfocus=y>z</a></svg>`);
      assert.doesNotMatch(html, /[\s/"']on[a-z]+\s*=/i, html);
    });

    it("finds tags that a quote in a raw-text element or a comment would hide from a simpler scan", () => {
      const html = preview(`<textarea><div title="</textarea><img src=x onerror=alert(1)>"></textarea>`
        + `<!-- <div title="--><img src=x onerror=alert(2)> "> -->`
        + `<svg><style><img src=x onerror=alert(3)></style></svg>`
        + `<noscript><div title="</noscript><img src=x onerror=alert(4)>"></noscript>`);
      assert.doesNotMatch(html, /onerror/i, html);
    });
  });

  describe("clean-up rounds", () => {
    // `hidden` is `/on` + `/onerror=""` + `error=""`: the first round removes the inner handler, which glues
    // `onerror=""` together, which only the second round removes, which finally glues `sr` + `cdoc` into `srcdoc`.
    const glued = (before: string, after: string) => `${before}/on/onerror=""error=""${after}`;

    it("never lets an attribute that only forms during clean-up keep an unsanitized srcdoc or frame document", () => {
      const html = preview(
        `<iframe ${glued("sr", `cdoc="&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;"`)}></iframe>`
        + `<iframe ${glued("s", `rc="data:text/html;base64,${b64(SCRIPTY)}"`)}></iframe>`
        + `<object ${glued("da", `ta="data:text/html,${encodeURIComponent(SCRIPTY)}"`)}></object>`
        + `<iframe ${glued("s", `rc="data:image/png;base64,AAAA"`)}></iframe>`,
      );
      assert.doesNotMatch(html, /srcdoc/i, html);
      assert.doesNotMatch(html, /<script|&lt;script|onerror/i, html);
      const frames = [...html.matchAll(/<iframe\b[^>]*?\ssrc="([^"]*)"/gi)].map((m) => m[1]);
      assert.deepEqual(frames, ["about:blank", "data:image/png;base64,AAAA"]);
      assert.equal(attrOf(html, "object", "data"), "about:blank");
    });

    it("keeps what the first pass already sanitized through the clean-up rounds", () => {
      const html = preview(`<iframe srcdoc="&lt;p&gt;kept&lt;/p&gt;&lt;script&gt;x&lt;/script&gt;"></iframe><iframe src="data:text/html,%3Cp%3Ekept2%3C/p%3E"></iframe>`);
      assert.match(html, /srcdoc="&lt;p&gt;kept&lt;\/p&gt;"/);
      assert.match(decodeDoc(attrOf(html, "iframe", "src")!), /kept2/);
    });

    it("gives up on input that needs more than MAX_CLEANUP_ROUNDS, quickly and with MhtmlParseError", () => {
      const nest = (d: number): string => (d === 0 ? `/onerror=""` : `/on${nest(d - 1)}error=""`);
      assert.equal(MAX_CLEANUP_ROUNDS, 8);
      assert.doesNotMatch(preview(`<img src=x ${nest(3)}>`), /[\s/"']onerror\s*=/i, "a shallow chain converges");
      const t0 = performance.now();
      assert.throws(() => preview(`<img src=x ${nest(50)}>`),
        (e: unknown) => e instanceof MhtmlParseError && e.message === "the page could not be cleaned");
      assert.ok(performance.now() - t0 < 2000, "does not hang");
    });
  });

  describe("entities the converter cannot decode", () => {
    const glued = (before: string, after: string) => `${before}/on/onerror=""error=""${after}`;
    // What a browser reads out of an attribute value for the entities these tests use.
    const browserDecode = (s: string) => s
      .replace(/&(LT|lt);?/g, "<").replace(/&(GT|gt);?/g, ">").replace(/&(QUOT|quot);?/g, '"').replace(/&amp;/gi, "&");
    const srcdocs = (html: string) => [...html.matchAll(/\ssrcdoc=(["'])(.*?)\1/g)].map((m) => browserDecode(m[2]!));

    it("does not trust a clean-up-formed srcdoc that decodes (in a browser) to what a first-pass srcdoc says as text", () => {
      const html = preview(
        `<iframe srcdoc="&amp;LT;script&amp;GT;alert(1)&amp;LT;/script&amp;GT;"></iframe>`
        + `<iframe ${glued("sr", `cdoc="&LT;script&GT;alert(1)&LT;/script&GT;"`)}></iframe>`,
      );
      assert.equal(srcdocs(html).length, 1, "only the twin keeps a srcdoc");
      for (const d of srcdocs(html)) assert.doesNotMatch(d, /<script/i, d);
      assert.doesNotMatch(html, /&LT|&GT/, "nothing a browser would decode into a tag is left");
      assert.doesNotMatch(html, /<script/i);
    });

    it("decodes the legacy upper-case forms, with and without a semicolon, before rewriting a srcdoc", () => {
      const html = preview(`<iframe srcdoc="&LTscript&GTalert(1)&LT/script&GT &LT;img src=x onerror=alert(2)&GT;ok"></iframe>`);
      const [d] = srcdocs(html);
      assert.ok(d, html);
      assert.doesNotMatch(d!, /<script|onerror/i, d);
      assert.match(d!, /ok/);
    });

    it("writes a trusted srcdoc and a trusted frame document back re-encoded on the clean-up passes", () => {
      // The attribute is already trusted when the clean-up passes meet it, but written as the page spelled it.
      const doc = "<p>kept</p>";
      const html = preview(`<iframe srcdoc="&lt;p&gt;kept&lt;/p&gt;"></iframe>`);
      assert.match(html, /srcdoc="&lt;p&gt;kept&lt;\/p&gt;"/);
      assert.equal(srcdocs(html)[0], doc);
    });

    it("drops a srcdoc with an entity it cannot decode and blanks such frame documents, glued or not", () => {
      const html = preview(
        `<iframe srcdoc="&lt;p&gt;a&zzzunknown;b"></iframe>`
        + `<iframe ${glued("sr", `cdoc="&lt;p&gt;a&zzzunknown;b"`)}></iframe>`,
      );
      assert.doesNotMatch(html, /srcdoc/i, html);
    });

    it("blanks a frame document that has an unknown entity, even a plain image", () => {
      const png = "data:image/png;base64,AAAA&zzzunknown;";
      for (const [name, build] of [
        ["iframe", (src: string) => `<iframe src="${src}"></iframe>`],
        ["object", (src: string) => `<object data="${src}"></object>`],
        ["embed", (src: string) => `<embed src="${src}">`],
      ] as const) {
        const attr = name === "object" ? "data" : "src";
        for (const html of [
          preview(build(png)),
          preview(name === "object" ? `<object ${glued("da", `ta="${png}"`)}></object>` : `<${name} ${glued("s", `rc="${png}"`)}>`),
          preview(build("data:text/html,%3Cp%3Ex%3C/p%3E&zzzunknown;")),
        ]) {
          assert.equal(attrOf(html, name, attr), "about:blank", `${name}: ${html}`);
        }
      }
    });

    it("replaces a URL that has an unknown named entity, outside frames with #", () => {
      const html = preview(
        `<a href="java&zzzunknown;script:alert(1)">a</a><a href="https://ok.test/?a=1&amp;b=2&bar=3">ok</a>`
        + `<img src="x.png&zzzunknown;" srcset="y.png 1x, z.png&zzzunknown; 2x"><a ping="https://ok.test/p&zzzunknown;">p</a>`
        + `<svg><a><animate attributeName="href" values="a;java&zzzunknown;script:alert(1)"/></a></svg>`,
      );
      assert.equal(attrOf(html, "a", "href"), "#");
      assert.match(html, /<a href="https:\/\/ok\.test\/\?a=1&amp;b=2&bar=3">ok<\/a>/, "a bare & in a query string is not an entity");
      assert.equal(attrOf(html, "img", "src"), "#");
      assert.doesNotMatch(html, /zzzunknown|javascript/i, html);
    });
  });

  describe("URL schemes", () => {
    it("replaces any scheme that is not on the allow-list, however it is written", () => {
      const bad = [
        "javascript:alert(1)", " JaVaScRiPt:alert(1)", "&#106;avascript:alert(1)", "&#x6A;avascript:alert(1)", "&#106avascript:alert(1)",
        "java&Tab;script:alert(1)", "java&NewLine;script:alert(1)", "jav&#x09;ascript:alert(1)", "javascript&colon;alert(1)",
        "\u0001javascript:alert(1)", "vbscript:msgbox(1)", "livescript:x", "file:///etc/passwd", "ftp://x/", "blob:https://x/1", "&unknown;javascript:alert(1)",
      ];
      const tags = bad.map((u) => `<a href="${u}">a</a><form action="${u}"><button formaction="${u}">b</button></form>`
        + `<svg><a xlink:href="${u}">s</a><use href="${u}"/></svg><object data="${u}"></object><video poster="${u}"></video>`
        + `<img src="${u}" srcset="https://ok.test/a.png 1x, ${u} 2x"><a ping="https://ok.test/p ${u}">p</a><td background="${u}">`);
      const html = preview(tags.join(""));
      assert.doesNotMatch(html, /javascript|vbscript|livescript|file:|ftp:|blob:|passwd|unknown;/i, html);
    });

    it("keeps http, https, mailto, tel, data, relative and fragment URLs", () => {
      const ok = ["https://ok.test/a?b=1&amp;c=2", "http://ok.test/", "mailto:a@b.test", "TEL:+1555", "data:image/png;base64,AAAA", "/rel/path", "dir/a:b", "#frag", "?q=1"];
      const html = preview(ok.map((u) => `<a href="${u}">x</a>`).join(""));
      for (const u of ok) assert.ok(html.includes(`<a href="${u}">x</a>`), u + "\n" + html);
    });

    it("neutralises javascript: set by SVG animation", () => {
      const html = preview(`<svg><a><animate attributeName="href" values="https://ok.test/;java&#115;cript:alert(1)"/><set attributeName=href to=javascript:alert(2) /></a></svg>`);
      assert.doesNotMatch(html, /javascript/i, html);
    });
  });

  describe("doctype", () => {
    const rootOnly = (html: string) => {
      const root = { contentType: "text/html", charset: "utf-8", location: "https://x.test/", contentId: null, body: Buffer.from(html) };
      return conv({ root, parts: [root] });
    };
    const readBack = async (html: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mhtml-"));
      try {
        const file = path.join(dir, "p.html");
        fs.writeFileSync(file, html);
        return await savedPageUrl(file);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    it("still lets savedPageUrl read the header after a hostile, unclosed, legacy or missing doctype", async () => {
      for (const page of [
        `<!DOCTYPE html PUBLIC "a>b"><html><body><p>"x"</p></body></html>`,
        `<!DOCTYPE html PUBLIC '-//W3C>' 'http://x/y>'><p>x</p>`,
        `<!DOCTYPE html PUBLIC "never closed <p>text</p>`,
        `<!DOCTYPE html`,
        `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd"><html><body>x</body></html>`,
        `<!DOCTYPE html><html><body>x</body></html>`,
        `<html><body>no doctype</body></html>`,
      ]) {
        const out = rootOnly(page);
        assert.ok(out.includes(HEADER), page);
        assert.equal(await readBack(out), PAGE_URL, `${page}\n${out}`);
      }
    });

    it("keeps the doctype kind but rebuilds it without > or quotes in identifiers", () => {
      assert.ok(rootOnly(`<!DOCTYPE html PUBLIC "a>b"><p>x</p>`).startsWith(`<!DOCTYPE html PUBLIC "ab">\n<!--`));
      assert.ok(rootOnly(`<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><p>x</p>`)
        .startsWith(`<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">\n<!--`));
      assert.ok(rootOnly(`<!doctype html system 'about:legacy-compat'><p>x</p>`).startsWith(`<!DOCTYPE html SYSTEM "about:legacy-compat">\n<!--`));
      assert.ok(rootOnly(`<!doctype html><p>x</p>`).startsWith(`<!DOCTYPE html>\n<!--`));
      assert.ok(rootOnly(`<!DOCTYPE html PUBLIC "never closed`).startsWith(`<!DOCTYPE html>\n<!--`));
    });
  });

  it("looks media up without the fragment", () => {
    const body = `<video src="https://x/v.mp4#t=5"></video>`;
    const withMedia = conv(parseMhtml(blinkMhtml({ bodyHtml: body })), { media: new Map([["https://x/v.mp4", "data:video/mp4;base64,AAAA"]]) });
    assert.match(withMedia, /<video src="data:video\/mp4;base64,AAAA">/);
    assert.match(preview(body), /src="https:\/\/x\/v\.mp4#t=5"/, "without a map entry the reference stays");
  });
});

describe("mhtmlToHtml keepScripts (interactive 3D)", () => {
  const js = (url: string, body: string) => ({ headers: ["Content-Type: text/javascript", `Content-Location: ${url}`], body });
  const archive = () => parseMhtml(blinkMhtml({
    bodyHtml: `<div id="stage"><img src="x" onerror="alert(1)"><a href="javascript:alert(2)">l</a></div>`,
    extraParts: [
      js("https://example.com/js/main.js", `import { draw } from "./scene.js";import{sum}from"/lib/util.js";import three from "three";import("../js/scene.js");`),
      js("https://example.com/js/scene.js", `export const draw = 1; export const wasm = new URL("../libs/d.wasm", import.meta.url);`),
      js("https://example.com/lib/util.js", `export const sum = 2;`),
    ],
  }));
  const scripts = [
    { attrs: [["type", "importmap"]] as Array<[string, string]>, text: `{"imports":{"three":"./lib/util.js"}}` },
    { attrs: [["type", "module"], ["src", "/js/main.js"], ["onload", "alert(3)"], ["integrity", "sha384-x"]] as Array<[string, string]>, text: "" },
    { attrs: [] as Array<[string, string]>, text: `window.inline = "</script><b>";` },
    { attrs: [["type", "x-shader/x-vertex"], ["id", "vs"], ["class", "c"], ["title", "t"], ["data-x", "1"], ["attributionsrc", ""], ["nonce", "n"], ["foo", "b"]] as Array<[string, string]>, text: "void main() {}" },
  ];
  const runtime = new Map([
    ["https://example.com/model.bin", "data:application/octet-stream;base64,AAAA"],
    ["https://example.com/line\u2028sep\u2029", "data:application/octet-stream;base64,AAAA"],
  ]);
  const convert = () => mhtmlToHtml(archive(), { pageUrl: PAGE_URL, savedAt: SAVED_AT, keepScripts: { runtime, scripts } });
  const importMap = (html: string) =>
    JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)![1]!) as { imports: Record<string, string> };

  it("keepScripts maps modules and rewrites relative imports", () => {
    const html = convert();
    const { imports } = importMap(html);
    for (const u of ["https://example.com/js/main.js", "https://example.com/js/scene.js", "https://example.com/lib/util.js"]) {
      assert.match(imports[u] ?? "", /^data:text\/javascript;/, u);
    }
    const main = decodeDataUri(imports["https://example.com/js/main.js"]!);
    assert.ok(main.includes(`from "https://example.com/js/scene.js"`), main);
    assert.ok(main.includes(`from"https://example.com/lib/util.js"`), main);
    assert.ok(main.includes(`import("https://example.com/js/scene.js")`), main);
    assert.ok(main.includes(`from "three"`), "a bare specifier is left to the import map");
    const scene = decodeDataUri(imports["https://example.com/js/scene.js"]!);
    assert.ok(scene.includes(`new URL("../libs/d.wasm", "https://example.com/js/scene.js")`), "import.meta.url is the module's own address, not its data: URI");
    assert.equal(imports.three, imports["https://example.com/lib/util.js"], "the page's own import map is merged, resolved against the page");
    assert.match(html, /<script type="module">import "https:\/\/example\.com\/js\/main\.js";<\/script>/, "the entry module goes through the import map");
  });

  it("keepScripts puts the shim first, uses the 3D CSP and still strips handlers and javascript: URLs", () => {
    const html = convert();
    const csp = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data:; font-src data:; media-src data: blob:; frame-src data:; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; worker-src data: blob:; connect-src data: blob:";
    assert.ok(html.includes(`-->\n<meta http-equiv="content-security-policy" content="${csp}"><script>`), html.slice(0, 600));
    for (const markup of [`<!-- <head> --><html><head></head><body>x</body></html>`, `<html data-x="<head>"><head></head><body>x</body></html>`]) {
      const r = { contentType: "text/html", charset: "utf-8", location: "https://example.com/", contentId: null, body: Buffer.from(markup) };
      const out = mhtmlToHtml({ root: r, parts: [r] }, { pageUrl: PAGE_URL, savedAt: SAVED_AT, keepScripts: { runtime, scripts: [] } });
      const after = out.slice(out.indexOf("-->\n") + 4);
      assert.ok(after.startsWith(`<meta http-equiv="content-security-policy" content="${csp}"><script>(function () {`), `CSP meta, then the shim, before ${markup}: ${after.slice(0, 200)}`);
    }
    assert.ok(html.indexOf("https://example.com/model.bin") < html.indexOf(`<script type="importmap">`), "the shim (with its map) comes before the import map");
    assert.doesNotMatch(html, /onerror|onload|javascript:|integrity|pwned/i);
    const inline = /<script src="(data:text\/javascript;[^"]+)"><\/script>/.exec(html);
    assert.equal(decodeDataUri(inline![1]!), `window.inline = "</script><b>";`, "an inline classic script becomes a data: URI");
    assert.match(html, /<script type="x-shader\/x-vertex" id="vs" class="c" title="t" data-x="1">void main\(\) \{\}<\/script>/,
      "a data block keeps its id, class, title, data-* and text, and no other attribute");
    assert.ok(!/[\u2028\u2029]/.test(html) && html.includes("line\\u2028sep\\u2029"), "line and paragraph separators are escaped in script JSON");
    assert.equal((html.match(/type="importmap"/g) ?? []).length, 1, "one merged import map");
  });

  it("without keepScripts the same page keeps no script", () => {
    assert.doesNotMatch(mhtmlToHtml(archive(), { pageUrl: PAGE_URL, savedAt: SAVED_AT }), /<script/i);
  });
});

describe("mhtmlToHtml output is a fixed point (a removed tag cannot glue a new one)", () => {
  const META = `<meta http-equiv="refresh" content="0">`;
  const LINK = `<link rel="preload" href="x">`;
  const root = (html: string) => ({ contentType: "text/html", charset: "utf-8", location: PAGE_URL, contentId: null, body: Buffer.from(html) });
  const marker = `<meta http-equiv="content-security-policy" content="`;
  // The page markup after the header and the CSP meta: what a second run would read as its input.
  const sanitize = (html: string, keepScripts?: { runtime: Map<string, string>; scripts: [] }) => {
    const out = mhtmlToHtml({ root: root(html), parts: [root(html)] }, { pageUrl: PAGE_URL, savedAt: SAVED_AT, keepScripts });
    return out.slice(out.indexOf('">', out.indexOf(marker)) + 2);
  };
  const STYLE_META = `<style><${META}/style><${META}script>alert(1)<${META}/script></style>`;
  const XMP_LINK = `<xmp><${LINK}/xmp><${LINK}script>alert(1)<${LINK}/script></xmp>`;
  const BASE = `<style><${META}/style><${META}base href="https://evil.example/"></style>`;
  const NASTY = [
    STYLE_META, XMP_LINK, BASE,
    `<noscript><${META}/noscript><${META}script>alert(1)<${META}/script></noscript>`,
    `<textarea><${LINK}/textarea><${LINK}img src=x onerror=alert(1)></textarea>`,
    `<title><${META}/title><${META}a href="javascript:alert(1)">x</a></title>`,
    `<style><${META}/style><${META}scr<script></script>ipt>alert(1)</script></style>`,
    `<style><${META}/style><${META}iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe></style>`,
    `<img src=x o<script></script>nerror=alert(1)><a href="java<script></script>script:alert(1)">l</a>`,
    `<scr<script></script>ipt>alert(1)</script><ba<script></script>se href="https://evil.example/">`,
  ];

  it("style + meta refresh cannot glue a <script>", () => {
    assert.doesNotMatch(sanitize(STYLE_META), /<script|alert/i);
  });
  it("xmp + link preload cannot glue a <script>", () => {
    assert.doesNotMatch(sanitize(XMP_LINK), /<script|alert/i);
  });
  it("style + meta refresh cannot glue a <base>", () => {
    assert.doesNotMatch(sanitize(BASE), /<base/i);
  });
  it("on the 3D path the page markup is cleaned the same, so only the rebuilt scripts are left", () => {
    const out = sanitize(STYLE_META + XMP_LINK + BASE, { runtime: new Map(), scripts: [] });
    const page = out.slice(out.indexOf("</script>", out.indexOf(`type="importmap"`)) + 9);
    assert.doesNotMatch(page, /<script|alert|<base/i, page);
  });
  it("sanitize(sanitize(x)) === sanitize(x) and no script, base, handler or javascript: URL is left", () => {
    for (const x of NASTY) {
      const once = sanitize(x);
      assert.equal(sanitize(once), once, `not a fixed point: ${x}`);
      assert.doesNotMatch(once, /<script|<base|onerror|javascript:|alert\(1\)<\/script/i, `${x} -> ${once}`);
    }
  });
});
