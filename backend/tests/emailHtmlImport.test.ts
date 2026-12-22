/**
 * Plan Phase 5 — pasted HTML: the cleaning (htmlImport.ts), the Custom HTML block in the design model
 * (cleaned on every parse, pictures held to the library rule) and in the compiler (its own look, its mobile
 * styles in the head, the editing markers stripped).
 */
import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { attachImportedAssets, blockPictures, cleanEmailHtml } from "../src/services/emailDesign/htmlImport.js";
import { designFromPastedHtml, parseDesign, validateDesign } from "../src/services/emailDesign/design.js";
import { compileDesign } from "../src/services/emailDesign/compile.js";

const HOSTILE = `<!doctype html><html><head><title>x</title>
<script>alert(1)</script><link rel="stylesheet" href="https://evil.example/x.css">
<style>
@import url(https://evil.example/x.css);
@font-face { font-family: X; src: url(https://fonts.example/x.woff); }
.btn { color: #fff; background: url(https://track.example/b.png); }
@media only screen and (max-width: 600px) { .col { width: 100% !important; font-family: "Helvetica Neue"; } }
</style></head>
<body bgcolor="#eeeeee" onload="steal()">
<!--[if mso]><table><tr><td>Outlook only</td></tr></table><![endif]-->
<span style="display:none;font-size:0">Hidden preheader text</span>
<table width="600" onclick="x()"><tr><td class="col" style="padding:20px;background-image:url(https://x/y.png);color:#333">
<h1 style="font-family:Arial">Hello {{HCP Name}}</h1>
<p>Visit <a href="javascript:alert(1)">this</a>, <a href="http://plain.example">that</a> or <a href="https://example.com/info" onclick="t()">our site</a>.</p>
<img src="https://cdn.example.com/hero.png" alt="Hero" width="560">
<img src="https://cms.example.com/api/public-asset/abc123.png" alt="Logo">
<img src="https://tracker.example/open.gif" width="1" height="1">
<form action="https://x"><input name="q"><button>Go</button></form>
<svg><circle r="5"/></svg><iframe src="https://x"></iframe><object data="x.swf"></object>
</td></tr></table></body></html>`;

describe("Pasted HTML: cleaning", () => {
  const out = cleanEmailHtml(HOSTILE);
  const removed = Object.fromEntries(out.report.removed.map((r) => [r.what, r.count]));

  it("removes everything that runs, loads, tracks or hides", () => {
    for (const bad of [/<script/i, /alert\(/, /onload|onclick/i, /<iframe/i, /<object/i, /<form/i, /<input/i, /<svg/i, /javascript:/i, /url\(/i, /@import/i, /@font-face/i, /Outlook only/, /Hidden preheader/, /tracker\.example/, /evil\.example/]) {
      assert.doesNotMatch(out.html + out.css, bad, String(bad));
    }
    assert.equal(removed.script, 1);
    assert.equal(removed["event handlers"], 3, "body onload, table onclick, link onclick");
    assert.equal(removed["tracking pixel"], 1);
    assert.equal(removed["hidden text"], 1);
    assert.equal(removed["Outlook-only section"], 1);
    assert.equal(removed["links that are not https, mail or phone"], 2, "javascript: and plain http");
    assert.equal(removed["outside font"], 1);
    assert.equal(removed["outside style sheets"], 2, "the <link> and the @import");
    assert.ok(out.report.warnings.some((w) => /preheader/i.test(w)));
  });

  it("keeps the email's look: tables, inline styles, its mobile rules, safe links, merge fields", () => {
    assert.match(out.html, /^<table width="100%" style="width:100%">/, "the 600 px card, full width: the CMS email is its frame");
    assert.match(out.html, /style="padding:20px;color:#333"/);
    assert.match(out.html, /href="https:\/\/example\.com\/info" target="_blank"/);
    assert.match(out.html, /Hello \{\{HCP Name\}\}/);
    assert.match(out.css, /@media only screen and \(max-width: 600px\)/);
    assert.match(out.css, /'Helvetica Neue'/, "double quotes become single (the wire format would break them)");
    assert.doesNotMatch(out.html, /#eeeeee/, "the body colour belonged to the outer frame, which the layout replaces");
  });

  it("library pictures stay (as a CMS path); outside ones are listed and lose their address", () => {
    assert.match(out.html, /src="\/api\/public-asset\/abc123\.png"/);
    assert.doesNotMatch(out.html, /cdn\.example\.com/);
    assert.deepEqual(out.report.outsideImages, [{ marker: "i1", url: "https://cdn.example.com/hero.png" }]);
  });

  it("marks the editable places, and cleaning clean output changes nothing", () => {
    assert.match(out.html, /<h1 style="font-family:Arial" data-cms-edit="e1">/);
    assert.match(out.html, /<p data-cms-edit="e2">/);
    const again = cleanEmailHtml(out.html, { css: out.css });
    assert.equal(again.html, out.html);
    assert.equal(again.css, out.css);
    assert.deepEqual(again.report.removed, []);
  });

  it("an imported picture carries its draft asset until a library picture replaces it", () => {
    const withAsset = attachImportedAssets(out.html, new Map([["i1", 77]]));
    const pics = blockPictures(withAsset);
    assert.deepEqual(pics.map((p) => [p.marker, p.src, p.assetId]), [["i1", null, 77], ["i2", "/api/public-asset/abc123.png", null]]);
  });

  it("refuses a paste larger than the import takes", () => {
    assert.throws(() => cleanEmailHtml("x".repeat(400 * 1024)), /import takes up to/);
  });
});

describe("Pasted HTML: the Custom HTML block", () => {
  const cleaned = cleanEmailHtml(HOSTILE);

  it("a whole email becomes the email plus the attached documents place (mandatory and footer are optional)", () => {
    const design = designFromPastedHtml(cleaned);
    assert.deepEqual(design.rows.map((r) => r.columns[0].blocks[0].type), ["html", "attachments"]);
  });

  it("is cleaned on every parse: a hand-crafted save cannot smuggle anything in", () => {
    const design = parseDesign({
      schemaVersion: 1,
      settings: {},
      rows: [{ id: "r1", columns: [{ width: 100, blocks: [{ id: "h1", type: "html", html: '<p onclick="x()">Hi<script>bad()</script></p><img src="https://evil.example/a.png" alt="A">', css: "@import url(x.css); p { color: red; }" }] }] }],
    });
    const b = design.rows[0].columns[0].blocks[0];
    assert.doesNotMatch(b.html!, /onclick|script|evil\.example/);
    assert.doesNotMatch(b.css!, /@import/);
    assert.match(b.css!, /color: red/);
  });

  it("a picture not from the library blocks publishing until one is chosen", () => {
    const design = designFromPastedHtml(cleaned);
    const issues = validateDesign(design);
    assert.ok(issues.some((i) => i.key === "html_image_pending" && i.level === "block"), JSON.stringify(issues));
    const withAsset = designFromPastedHtml({ ...cleaned, html: attachImportedAssets(cleaned.html, new Map([["i1", 5]])) });
    assert.ok(validateDesign(withAsset).some((i) => i.key === "html_image_pending" && /asset #5/.test(i.message)));
  });

  it("compiles with its own look: its styles in the head, its pictures on the CMS address, no editing markers", () => {
    const fixed = cleaned.html.replace(/<img alt="Hero" width="560" data-cms-img="i1">/, '<img src="/api/public-asset/hero9.png" alt="Hero" width="560" data-cms-img="i1">');
    const design = designFromPastedHtml({ html: fixed, css: cleaned.css });
    assert.ok(!validateDesign(design).some((i) => i.key === "html_image_pending"));
    const out = compileDesign(design, { assetBaseUrl: "https://cms.example.org" });
    assert.match(out.html, /<style>[^<]*@media only screen and \(max-width: 600px\)[^<]*<\/style><\/head>/);
    assert.match(out.html, /src="https:\/\/cms\.example\.org\/api\/public-asset\/hero9\.png"/);
    assert.doesNotMatch(out.html, /data-cms-(edit|img|asset)/);
    assert.match(out.text, /Hello \{\{HCP Name\}\}/, "the plain-text part says the same");
    assert.match(out.html, /\{\{attachments\}\}/, "the attached documents place is there");
    assert.doesNotMatch(out.html, /data-cms-block="mandatory"/, "no mandatory block unless one is added");
  });
});

describe("Pasted HTML: a whole email in its own frame", () => {
  // The shape most email tools export: a full-width background table centring a 600 px card.
  const FRAMED = `<!DOCTYPE html><html><head><style>@media only screen and (max-width: 620px) { .wrap { width: 100% !important; } }</style></head>
<body style="margin:0;padding:0;background:#f3f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f4f6;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;background:#ffffff;border-radius:12px;">
<tr><td class="pad" style="padding:20px 32px;background:#1e3a8a;border-radius:12px 12px 0 0;"><span style="color:#ffffff">ACAROID</span></td></tr>
<tr><td class="pad" style="padding:28px 32px;"><p>Dear Dr. {{HCP Name}},</p></td></tr>
</table></td></tr></table></body></html>`;

  it("keeps only the email card, full width, so it lines up with the blocks after it", () => {
    const out = cleanEmailHtml(FRAMED);
    assert.match(out.html, /^<table role="presentation" class="wrap" width="100%"/, out.html.slice(0, 200));
    assert.doesNotMatch(out.html, /#f3f4f6|width:600px|border-radius/, "no outer frame, no fixed width, no rounded card of its own");
    assert.match(out.html, /background:#1e3a8a/, "its own bands stay");
    assert.ok(out.report.warnings.some((w) => /outer frame/.test(w)));
    const again = cleanEmailHtml(out.html, { css: out.css });
    assert.equal(again.html, out.html, "stable on every later save");
    const compiled = compileDesign(designFromPastedHtml(out)).html;
    assert.equal((compiled.match(/width="600"/g) ?? []).length, 1, "one 600 px card: the CMS email's own");
  });

  it("unwraps a framed email pasted into a block or edited as code too; a smaller table keeps its width", () => {
    // The stored block (no <html>): the frame still goes, so it is as wide as the Footer and Mandatory blocks.
    const inner = FRAMED.replace(/^[\s\S]*<body[^>]*>/, "").replace(/<\/body>[\s\S]*$/, "");
    const frag = cleanEmailHtml(inner);
    assert.match(frag.html, /^<table role="presentation" class="wrap" width="100%"/, frag.html.slice(0, 200));
    assert.equal(cleanEmailHtml(`<table width="600"><tr><td><p>Hi</p></td></tr></table>`).html.includes('width="100%"'), true, "a lone card fills the CMS card");
    assert.match(cleanEmailHtml(`<table width="300"><tr><td><p>Hi</p></td></tr></table>`).html, /width="300"/);
  });

  it("drops page-wide styles (they would restyle the whole CMS email) and keeps the rest", () => {
    const out = cleanEmailHtml(`<p class="x">Hi</p>`, { css: "body { margin:0; background:#f4f6f8; } html, body { padding:0 } body .x { color:#111111 } .y { color:#222222 }" });
    assert.doesNotMatch(out.css, /(^|[\s,}])(html|body)\b/, out.css);
    assert.match(out.css, /\.x \{ color:#111111 \}/, "'body .x' keeps its rule as '.x'");
    assert.match(out.css, /\.y/);
    assert.ok(out.report.removed.some((r) => /page-wide style/.test(r.what)));
  });

  it("reads the pasted email's look: brand colour, text colour, font and page background", () => {
    const out = cleanEmailHtml(FRAMED.replace("<p>Dear", `<p style="color:#1f2937;font-family:Arial, sans-serif">Dear`));
    assert.deepEqual(out.look, { primary: "#1e3a8a", onPrimary: "#ffffff", ink: "#1f2937", background: "#f3f4f6", font: "arial" });
    const design = designFromPastedHtml(out, out.look);
    assert.equal(design.settings.primary, "#1e3a8a", "the layout's buttons, mandatory information and footer match it");
  });
});
