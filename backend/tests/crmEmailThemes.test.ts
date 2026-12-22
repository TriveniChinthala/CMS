/**
 * Brand themes for Approved Email: the sanitiser keeps only what email clients and the brand allow, the renderer
 * draws the theme around the author's content, tokens stay for Salesforce, and an address is never visible.
 */
import "./helpers/loadTestEnv.js";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CRM_THEMES, FONT_SIZES, MAX_EMAIL_HTML_BYTES, brandAssetFiles, footerLinesOf, themesForTenant, paletteColors, themePalette, validateFooter, logoFileFor, getTheme, renderDocumentButtons, renderThemedEmail, sanitizeEmailHtml, themeForBrand,
  themedEmailIssues, tint, wireSafeHtml, fillSampleTokens, fillSampleHtml,
} from "../src/services/crmEmailThemes.js";
import { CrmEmailTemplateServiceError, fieldSampleHtml, fieldSampleValues, htmlToBodyText, normaliseSubject, renderBodyHtml, renderPlainPreviewHtml, validateCrmMetadata, validateTemplateFields } from "../src/services/crmEmailTemplates.js";

const BODY =
  "<p>Dear {{HCP Name}},</p>" +
  '<h2>Efficacy</h2><div data-cms-block="highlight"><p>Well tolerated in everyday use.</p></div>' +
  '<div data-cms-block="argument" data-title="Efficacious">Proven in trials.</div>' +
  '<div data-cms-block="info" data-title="Good to know">Take as directed.</div>' +
  "<div>{{attachments}}</div>" +
  "<p>Regards,<br/>{{Rep Name}}</p>" +
  '<div data-cms-block="mandatory"><p>Prescribing information: see the local summary of product characteristics.</p></div>';

const links = [
  { label: "Product brochure", url: "https://cms.example.com/v/AAAA" },
  { label: "Dosing guide", url: "https://cms.example.com/v/BBBB" },
];

const visibleText = (html: string) => html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ");

describe("brand themes: selection", () => {
  it("picks the product theme from the brand name, and none for an unknown brand", () => {
    assert.equal(themeForBrand("ACAROID")?.id, "acaroid");
    assert.equal(themeForBrand("Allergovit® Pollen")?.id, "allergovit");
    assert.equal(themeForBrand("NOVO-HELISEN Depot")?.id, "novo-helisen");
    assert.equal(themeForBrand("Allergopharma")?.id, "allergopharma");
    assert.equal(themeForBrand("Some Other Brand"), null);
    assert.equal(themeForBrand(""), null);
    assert.equal(getTheme("nope"), null);
  });

  it("uses the colours of the guidelines", () => {
    const byId = Object.fromEntries(CRM_THEMES.map((t) => [t.id, t]));
    assert.equal(byId.allergovit.primary, "#004f9f");
    assert.equal(byId.acaroid.primary, "#f9b22d");
    assert.equal(byId["novo-helisen"].primary, "#d70057");
    assert.equal(byId.diagnostics.primary, "#003b54");
    assert.equal(byId.acaroid.ink, "#a86100", "headlines on white use a readable orange");
    assert.equal(byId.allergovit.ink, byId.allergovit.primary);
    assert.equal(tint("#004f9f", 100), "#004f9f");
    assert.equal(tint("#000000", 0), "#ffffff");
  });
});

describe("brand themes: sanitising the author's HTML", () => {
  it("drops scripts, handlers, styles and unsafe addresses; keeps text, alignment and https links", () => {
    const dirty =
      '<p style="color:red;text-align:center;background:url(x)" onclick="x()">Hi <b>there</b></p>' +
      '<script>alert(1)</script><style>p{display:none}</style>' +
      '<a href="javascript:alert(1)">bad</a> <a href="https://ok.example.com/a?x=1&y=2">good</a> <a href="http://plain.example.com">http</a>' +
      '<img src="http://x.example.com/a.png"><img src="https://x.example.com/a.png" alt="A" onerror="x()">' +
      "<iframe src=\"https://evil.example\"></iframe><marquee>old</marquee>";
    const clean = sanitizeEmailHtml(dirty);
    assert.ok(!/script|alert|onclick|onerror|iframe|display:none|background|color:red|javascript:|marquee|http:\/\//i.test(clean), clean);
    assert.ok(clean.includes('<p style="text-align:center">Hi <b>there</b></p>'));
    assert.ok(clean.includes('<a href="https://ok.example.com/a?x=1&amp;y=2">good</a>'));
    assert.ok(clean.includes('<img src="https://x.example.com/a.png" alt="A">'));
    assert.ok(clean.includes("old"), "the text of an unknown tag stays");
  });

  it("closes what was left open, drops stray closers, and escapes a lone <", () => {
    assert.equal(sanitizeEmailHtml("<p>one<b>two"), "<p>one<b>two</b></p>");
    assert.equal(sanitizeEmailHtml("one</p>two"), "onetwo");
    assert.equal(sanitizeEmailHtml("a < b"), "a &lt; b");
  });

  it("keeps a theme block, and flattens a div inside it", () => {
    const out = sanitizeEmailHtml('<div data-cms-block="highlight"><div>inner</div>text</div><div class="x">plain</div>');
    assert.equal(out, '<div data-cms-block="highlight">innertext</div><div>plain</div>');
    assert.equal(sanitizeEmailHtml('<div data-cms-block="evil">x</div>'), "<div>x</div>");
  });
});

describe("brand themes: the email", () => {
  const theme = getTheme("acaroid")!;
  // P0-6: the address comes from the template (or the product's required content), never from code.
  const FOOTER = ["Example Pharma GmbH · Main Street 1 · 12345 City"];
  const html = renderThemedEmail({ theme, subject: "Info for {{HCP Name}}", headline: "Back to full energy", preheader: "For {{HCP Name}}", bodyHtml: BODY, documents: links, footerLines: FOOTER });

  it("wraps the content in the theme: claim bar, headline, colours, footer", () => {
    assert.ok(html.startsWith("<!DOCTYPE html>"));
    assert.ok(html.includes("Allergen immunotherapy for house dust mite allergy"));
    assert.ok(html.includes("#f9b22d") && html.includes("Back to full energy"));
    assert.ok(html.includes("ACAROID®"));
    assert.ok(html.includes("Main Street 1") && !html.includes("Hermann-Körner"), "the given footer, no address from code");
    assert.ok(html.includes("Century Gothic"));
    assert.ok(html.includes("width='600'") && html.includes("max-width:100%"), "600 px, fluid on a phone");
  });

  it("leaves the merge tokens for Salesforce, and fills samples only for the preview", () => {
    assert.ok(html.includes("{{HCP Name}}") && html.includes("{{Rep Name}}"));
    const preview = renderThemedEmail({ theme, subject: "Info for {{HCP Name}}", bodyHtml: BODY, documents: links, sample: true });
    assert.ok(!preview.includes("{{HCP Name}}") && preview.includes("Dr. Recipient"));
  });

  it("shows each document as a button with its label, never as an address", () => {
    assert.ok(html.includes("href='https://cms.example.com/v/AAAA'") && html.includes(">Product brochure</a>"));
    assert.ok(!visibleText(html).includes("cms.example.com"), "no address in the visible text");
    assert.ok(!html.includes("{{attachments}}"));
    assert.ok(!/<p[^>]*>\s*<table/.test(html), "a table is never inside a paragraph");
    // Without links the element stays, for the preview to fill.
    assert.ok(renderThemedEmail({ theme, subject: "s", bodyHtml: BODY }).includes("{{attachments}}"));
  });

  it("draws the highlight, argument and info blocks, and puts the mandatory text last, small", () => {
    assert.ok(/Efficacious/.test(html) && html.includes("&#10003;"));
    assert.ok(html.includes("Good to know") && html.includes("Take as directed."));
    assert.ok(html.indexOf("Prescribing information") > html.indexOf("Regards"), "mandatory text comes after the content");
    assert.ok(html.indexOf("Prescribing information") < html.indexOf("Main Street 1"), "and before the footer");
    assert.ok(!html.includes("data-cms-block"), "the markers are gone");
  });

  it("is locked: the author's colours and fonts do not reach the email", () => {
    const out = renderThemedEmail({ theme, subject: "s", bodyHtml: '<p style="color:#ff0000;font-family:Comic Sans MS;font-weight:bold">x</p>' });
    assert.ok(!out.includes("#ff0000") && !out.includes("Comic"));
    assert.ok(out.includes("font-weight:bold") || out.includes("font-weight:700"));
  });

  it("escapes the headline and the subject", () => {
    const out = renderThemedEmail({ theme, subject: "<b>s</b>", headline: "A & <i>B</i>", bodyHtml: "<p>x</p>" });
    assert.ok(out.includes("A &amp; &lt;i&gt;B&lt;/i&gt;") && out.includes("&lt;b&gt;s&lt;/b&gt;"));
  });

  it("every theme renders", () => {
    for (const t of CRM_THEMES) {
      const out = renderThemedEmail({ theme: t, subject: "s", headline: "h", bodyHtml: BODY, documents: links });
      assert.ok(out.includes(t.primary) && out.includes(t.wordmark), t.id);
    }
  });

  it("escapes a document label", () => {
    const out = renderDocumentButtons(theme, [{ label: 'A "quoted" <label>', url: "https://x.example.com/v/1" }]);
    assert.ok(out.includes("A \"quoted\" &lt;label&gt;"));
  });
});

describe("brand themes: the email survives being sent as JSON", () => {
  it("contains nothing JSON escapes: no double quote, no line break, no backslash", () => {
    const body = BODY.replace("<p>Dear", '<p>Say "hi" \\ to\n<b>them</b></p>\n<p>Dear');
    for (const t of CRM_THEMES) {
      const html = renderThemedEmail({ theme: t, subject: 'A "b"', headline: 'He said "x"', bodyHtml: body, documents: links, assetBaseUrl: "https://cms.example.com" });
      assert.equal(JSON.stringify(html), `"${html}"`, `${t.id}: JSON.stringify changes nothing, so a receiver cannot corrupt it`);
      assert.ok(!/[\r\n"\\]/.test(html), t.id);
    }
  });

  it("is the same page: a decoded value renders with its images and styles", () => {
    const html = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "s", headline: "h", bodyHtml: BODY, assetBaseUrl: "https://cms.example.com" });
    assert.ok(/<img src='https:\/\/cms\.example\.com\/api\/public-brand\/logo-acaroid\.png' alt='ACAROID'/.test(html));
    assert.ok(html.includes("style='background:#f9b22d;padding:0'"));
    assert.ok(html.includes("font-family:Century Gothic,Gotham,Arial,Helvetica,sans-serif"));
  });

  it("writes a quote in text as &quot; and an apostrophe in an attribute as &#39;", () => {
    assert.equal(wireSafeHtml('<p title="O\'Brien">say "hi"</p>\n<p>b</p>'), "<p title='O&#39;Brien'>say &quot;hi&quot;</p><p>b</p>");
    assert.equal(wireSafeHtml('<a href="https://x.example.com/?a=1&amp;b=2">x</a>'), "<a href='https://x.example.com/?a=1&amp;b=2'>x</a>");
  });
});

describe("the preview shows the template's rep fields and matches the email the doctor gets", () => {
  const fields = validateTemplateFields([
    { key: "product", type: "picklist", label: "Product", required: true, defaultValue: "", options: [{ value: "ACAROID", label: "Acaroid" }, { value: "ALLERGOVIT", label: "Allergovit" }] },
    { key: "pick2", type: "picklist", label: "Second", required: false, defaultValue: "B", options: [{ value: "A", label: "Option A" }, { value: "B", label: "Option B" }] },
    { key: "note", type: "text", label: "Personal note", required: false, defaultValue: "", maxLength: 100 },
    { key: "greet", type: "text", label: "Greeting", required: false, defaultValue: "Hello there", maxLength: 100 },
  ]);

  it("picks a sample for each field: a picklist the VALUE of its default or first option (what Salesforce writes into the email), a text input its default or its label", () => {
    assert.deepEqual(fieldSampleValues(fields), { product: "ACAROID", pick2: "B", note: "[Personal note]", greet: "Hello there" });
    assert.deepEqual(fieldSampleValues([]), {});
  });

  it("puts the sample where {{key}} sits in the preview, and leaves the real email with the token", () => {
    const body = "<p>Dear {{HCP Name}}, about {{product}} and {{ note }}.</p>" + BODY.slice(BODY.indexOf('<div data-cms-block="mandatory">'));
    const theme = getTheme("acaroid")!;
    const preview = renderThemedEmail({ theme, subject: "s", bodyHtml: body, sample: true, sampleValues: fieldSampleValues(fields) });
    assert.ok(preview.includes("about ACAROID and [Personal note]."), "the picklist and the text input show a sample");
    assert.ok(preview.includes("Dr. Recipient"), "the built-in tokens are still filled");
    assert.ok(!preview.includes("{{product}}"));
    const sent = renderThemedEmail({ theme, subject: "s", bodyHtml: body });
    assert.ok(sent.includes("{{product}}") && sent.includes("{{ note }}"), "what is sent keeps the tokens for Salesforce");
  });

  it("plain layout: the preview is the paragraphs the doctor gets, each document as its label, never an address", () => {
    const body = "<p>Dear {{HCP Name}},</p><p>About {{product}}.</p><div>{{attachments}}</div><p>Regards,<br>{{Rep Name}}</p>";
    const html = fillSampleTokens(renderPlainPreviewHtml(body, ["Main document", "Demo video"]), fieldSampleValues(fields));
    assert.ok(html.includes("<a href=\"#\">Main document</a>") && html.includes("<a href=\"#\">Demo video</a>"), "each document is its label, as a link");
    assert.ok(html.includes("Dear Dr. Recipient,") && html.includes("About ACAROID."), "tokens show samples");
    assert.ok(!/https?:|: #/.test(html.replace(/href="[^"]*"/g, "")), "no address and no raw 'label: link' line is shown as text");
    assert.ok(!/<(table|html|body|h1)/i.test(html), "no header, greeting or footer shell around the paragraphs");
    // Exactly what a published plain template sends: the same function turns the same text into the HTML part.
    const links = [{ label: "Main document", url: "#" }, { label: "Demo video", url: "#" }];
    const text = htmlToBodyText(body).replace(/\{\{\s*attachments\s*\}\}/gi, () => links.map((l) => `${l.label}: ${l.url}`).join("\n"));
    assert.equal(renderPlainPreviewHtml(body, ["Main document", "Demo video"]), renderBodyHtml(text, links));
  });

  it("plain layout with no document selected says so instead of leaving the token", () => {
    const html = renderPlainPreviewHtml("<p>See {{attachments}}</p>", []);
    assert.ok(html.includes("[No documents selected]") && !html.includes("{{attachments}}"));
  });

  it("fills the subject's tokens the way the doctor's subject is filled, as plain text", () => {
    const f = validateTemplateFields([{ key: "x", type: "text", label: "X", required: false, defaultValue: "A & B", maxLength: 50 }]);
    assert.equal(fillSampleTokens(normaliseSubject("Re: {{x}} for {{HCP Name}}"), fieldSampleValues(f), false), "Re: A & B for Dr. Recipient");
  });

  it("rep view: each picklist is its own dropdown of its options, a text field a box, as on the iPad", () => {
    const html = fieldSampleHtml(fields);
    // The picklist: the labels the rep reads, the first option not chosen yet, so a "Select" line is selected.
    assert.ok(html.product!.startsWith("<select data-pick=\"product\""));
    assert.ok(html.product!.includes('<option value="" selected>Select\u2026</option>'));
    assert.ok(html.product!.includes('<option value="ACAROID">Acaroid</option>') && html.product!.includes('<option value="ALLERGOVIT">Allergovit</option>'));
    // A default, or a pick, is the selected option.
    assert.ok(fieldSampleHtml(fields, { product: "ALLERGOVIT" }).product!.includes('<option value="ALLERGOVIT" selected>Allergovit</option>'));
    assert.ok(fieldSampleHtml(fields, { product: "ALLERGOVIT" }).product!.includes("Select\u2026") === false);
    assert.ok(html.pick2!.includes('<option value="B" selected>Option B</option>'), "the default is selected");
    // The text field: a box with its label as the hint and its limit.
    assert.ok(html.note!.startsWith('<input type="text" data-text="note" placeholder="Personal note" maxlength="100"'));
    assert.ok(html.greet!.includes('value="Hello there"'), "the default text is in the box");
  });

  it("rep view: the dropdown is escaped, and only the body takes it (not the subject, headline or title)", () => {
    const tricky = validateTemplateFields([
      { key: "x", type: "picklist", label: 'Say "hi" & <go>'.replace(/[<>]/g, ""), required: false, defaultValue: "", options: [{ value: 'a"b', label: "A & B" }, { value: "c", label: "C" }] },
    ]);
    const sel = fieldSampleHtml(tricky).x!;
    assert.ok(sel.includes('value="a&quot;b"') && sel.includes(">A &amp; B<") && sel.includes('aria-label="Say &quot;hi&quot; &amp; go"'), sel);
    const body = "<p>As {{x}} please see.</p><div data-cms-block=\"mandatory\"><p>Legal.</p></div>";
    const out = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "Re {{x}}", headline: "About {{x}}", bodyHtml: body, sample: true, sampleValues: fieldSampleValues(tricky), sampleHtml: fieldSampleHtml(tricky) });
    assert.ok(/As <select data-pick=['"]x['"]/.test(out), "the dropdown sits in the sentence");
    const title = out.match(/<title>([^<]*)<\/title>/)![1]!;
    assert.ok(!title.includes("<select") && title.includes("Re "), "the title keeps the text sample");
    assert.ok(/<h1[^>]*>About [^<]*<\/h1>/.test(out), "the headline keeps the text sample");
    // Without the rep view nothing changes: plain text where the token sits.
    const doctor = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "s", bodyHtml: body, sample: true, sampleValues: fieldSampleValues(tricky) });
    assert.ok(!doctor.includes("<select") && doctor.includes("As a&quot;b please see."), "doctor view is text");
    // The plain layout takes it the same way, and leaves a token that is not a field alone.
    const plain = fillSampleTokens(fillSampleHtml(renderPlainPreviewHtml("<p>As {{x}} and {{y}}</p>", []), fieldSampleHtml(tricky)), fieldSampleValues(tricky));
    assert.ok(plain.includes("<select data-pick=\"x\"") && plain.includes("{{y}}"));
  });

  it("escapes a sample value", () => {
    const f = validateTemplateFields([{ key: "x", type: "text", label: "X", required: false, defaultValue: "A & B", maxLength: 50 }]);
    const out = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "s", bodyHtml: "<p>{{x}}</p>", sample: true, sampleValues: fieldSampleValues(f) });
    assert.ok(out.includes("A &amp; B"));
  });
});

describe("brand themes: what is wrong with an email", () => {
  const theme = getTheme("allergovit")!;
  it("is clean when the mandatory text is there", () => {
    const out = renderThemedEmail({ theme, subject: "s", bodyHtml: BODY, documents: links });
    assert.deepEqual(themedEmailIssues(BODY, out), []);
  });

  it("asks for the mandatory information, and not for an empty block", () => {
    const none = "<p>Hello</p>";
    assert.deepEqual(themedEmailIssues(none, renderThemedEmail({ theme, subject: "s", bodyHtml: none })).map((i) => i.key), ["mandatory"]);
    const empty = '<p>Hello</p><div data-cms-block="mandatory"><p>&nbsp;</p></div>';
    assert.deepEqual(themedEmailIssues(empty, renderThemedEmail({ theme, subject: "s", bodyHtml: empty })).map((i) => i.key), ["mandatory"]);
  });

  it("flags a visible address and a message that is too large", () => {
    const loud = BODY + "<p>See https://example.com/page for more.</p>";
    assert.ok(themedEmailIssues(loud, renderThemedEmail({ theme, subject: "s", bodyHtml: loud })).some((i) => i.key === "address"));
    const huge = BODY + `<p>${"x".repeat(MAX_EMAIL_HTML_BYTES)}</p>`;
    assert.ok(themedEmailIssues(huge, renderThemedEmail({ theme, subject: "s", bodyHtml: huge })).some((i) => i.key === "size"));
  });
});

describe("brand themes: the chosen theme is part of the CRM details", () => {
  const base = {
    cmsDocumentId: "Test_E-themed_1", templateName: "Themed", brand: "ACAROID", language: "English", contentType: "promotional",
    productSkuCode: "ACA-100", mlrReference: "MLR-1", allowedContentCmsDocumentIds: [] as string[],
  };

  it("keeps a known theme, treats blank as none, and refuses an unknown one", () => {
    assert.equal(validateCrmMetadata({ ...base, theme: "acaroid" }).theme, "acaroid");
    assert.equal(validateCrmMetadata({ ...base, theme: " allergovit " }).theme, "allergovit");
    assert.equal(validateCrmMetadata({ ...base }).theme, null);
    assert.equal(validateCrmMetadata({ ...base, theme: "" }).theme, null);
    assert.throws(
      () => validateCrmMetadata({ ...base, theme: "rainbow" }),
      (err: unknown) => err instanceof CrmEmailTemplateServiceError && /theme/i.test(JSON.stringify((err as { details?: unknown }).details)),
    );
  });
});

describe("brand themes: logos and pictures from the guidelines", () => {
  const dir = path.resolve(import.meta.dirname, "../src/assets/brand");
  const BASE = "https://cms.example.com";

  it("every logo and picture a theme uses is in the assets, a real image, and light enough for an email", () => {
    const files = brandAssetFiles();
    assert.ok(files.length >= 9, files.join(", "));
    for (const f of files) {
      const bytes = fs.readFileSync(path.join(dir, f));
      const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const jpg = bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]));
      assert.ok(f.endsWith(".png") ? png : jpg, `${f} is not the image its name says`);
      assert.ok(bytes.length > 5_000 && bytes.length < 200_000, `${f} is ${bytes.length} bytes`);
    }
  });

  it("shows the product logo, the key visual and the Allergopharma logo in the footer", () => {
    const html = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "s", headline: "h", bodyHtml: BODY, assetBaseUrl: BASE });
    assert.ok(html.includes(`src='${BASE}/api/public-brand/logo-acaroid.png'`));
    assert.ok(html.includes(`src='${BASE}/api/public-brand/hero-acaroid.jpg'`));
    assert.ok(html.indexOf("logo-allergopharma.png") > html.indexOf("Hermann-Körner"), "the company logo sits in the footer, after the address");
    assert.ok(html.includes("cms-stack"), "the columns stack on a phone");
  });

  it("has no key visual for the brands without one, and no second company logo on the Allergopharma theme", () => {
    const diagnostics = renderThemedEmail({ theme: getTheme("diagnostics")!, subject: "s", bodyHtml: BODY, assetBaseUrl: BASE });
    assert.ok(diagnostics.includes("logo-diagnostics.png") && !diagnostics.includes("hero-"));
    const corporate = renderThemedEmail({ theme: getTheme("allergopharma")!, subject: "s", bodyHtml: BODY, assetBaseUrl: BASE });
    assert.equal(corporate.split("logo-allergopharma.png").length - 1, 1, "the company logo is the header, not repeated in the footer");
  });

  it("uses the Depot logo for NOVO-HELISEN Depot and the plain one otherwise", () => {
    const t = getTheme("novo-helisen")!;
    assert.equal(logoFileFor(t, "NOVO-HELISEN Depot"), "logo-novo-helisen-depot.png");
    assert.equal(logoFileFor(t, "Novo-Helisen"), "logo-novo-helisen.png");
    assert.equal(logoFileFor(t, null), "logo-novo-helisen.png");
    assert.ok(renderThemedEmail({ theme: t, subject: "s", brand: "NOVO-HELISEN Depot", bodyHtml: BODY, assetBaseUrl: BASE }).includes("logo-novo-helisen-depot.png"));
  });

  it("falls back to the brand name as text without a public address, and refuses an insecure image address", () => {
    const html = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "s", bodyHtml: BODY });
    assert.ok(!html.includes("<img") && html.includes("ACAROID®"));
    const insecure = renderThemedEmail({ theme: getTheme("acaroid")!, subject: "s", bodyHtml: BODY, assetBaseUrl: "http://cms.example.com" });
    assert.ok(themedEmailIssues(BODY, insecure).some((i) => i.key === "images"));
  });
});

describe("brand themes: the text designer", () => {
  const theme = getTheme("acaroid")!;
  const ink = theme.ink;

  it("keeps bold, italic, underline, strike-through, a listed size and a colour from the brand palette", () => {
    const html =
      `<p>A <strong>bold</strong> <em>it</em> <u>under</u> <s>gone</s> ` +
      `<span style="color:${ink};font-size:18px">brand</span> <span style="background-color:#fff3a3">marked</span></p>`;
    const out = renderThemedEmail({ theme, subject: "s", bodyHtml: html });
    for (const piece of ["<strong", "<em", "<u", "<s>", `color:${ink}`, "font-size:18px", "background-color:#fff3a3"]) {
      assert.ok(out.includes(piece), piece);
    }
  });

  it("drops a colour that is not in the palette, a size that is not offered, and any font family", () => {
    const out = renderThemedEmail({ theme, subject: "s", bodyHtml: '<p><span style="color:#ff00aa;font-size:99px;font-family:Comic Sans MS;background:url(x)">x</span></p>' });
    assert.ok(!/ff00aa|99px|Comic|url\(/.test(out));
  });

  it("offers the brand's own colours, plain defaults without a theme, and a fixed set of sizes", () => {
    assert.ok(themePalette(theme).text.includes(ink) && themePalette(theme).text.includes("#1d1d1b"));
    assert.ok(themePalette(null).highlight.includes("#fff3a3"));
    assert.ok(paletteColors(theme).length >= 8);
    assert.deepEqual([...FONT_SIZES], [12, 13, 14, 16, 18, 20, 24, 28, 32]);
  });
});

describe("brand themes: the footer", () => {
  it("validates what the designer wrote: plain text, up to four short lines", () => {
    assert.equal(validateFooter(undefined).text, null);
    assert.equal(validateFooter("  \n ").text, null);
    assert.equal(validateFooter(" Line one \r\nLine two\n\n").text, "Line one\nLine two");
    assert.match(validateFooter("a\nb\nc\nd\ne").error ?? "", /at most 4/);
    assert.match(validateFooter("x".repeat(201)).error ?? "", /200/);
    assert.match(validateFooter("<b>hi</b>").error ?? "", /plain text/);
    assert.match(validateFooter(5).error ?? "", /text/);
    assert.deepEqual(footerLinesOf("a\n b \n"), ["a", "b"]);
    assert.equal(footerLinesOf(null), undefined);
  });

  it("replaces the standard address when set, escaping it, and keeps the company logo", () => {
    const theme = getTheme("acaroid")!;
    const own = renderThemedEmail({ theme, subject: "s", bodyHtml: "<p>x</p>", assetBaseUrl: "https://cms.example.com", footerLines: ["Acme Pharma & Co.", "<b>Reach us</b>"] });
    assert.ok(own.includes("Acme Pharma &amp; Co.") && own.includes("&lt;b&gt;Reach us&lt;/b&gt;"));
    assert.ok(!own.includes("Hermann-Körner") && own.includes("logo-allergopharma.png"));
    assert.ok(!renderThemedEmail({ theme, subject: "s", bodyHtml: "<p>x</p>" }).includes("Hermann-Körner"), "no address from code by default (P0-6)");
  });

  it("is part of the CRM details", () => {
    const base = { cmsDocumentId: "Test_E-footer_1", templateName: "T", brand: "ACAROID", language: "English", contentType: "promotional", productSkuCode: "A-1", mlrReference: "M-1", allowedContentCmsDocumentIds: [] as string[] };
    assert.equal(validateCrmMetadata({ ...base, footer: "Line one\nLine two" }).footer, "Line one\nLine two");
    assert.equal(validateCrmMetadata({ ...base }).footer, "");
    assert.throws(() => validateCrmMetadata({ ...base, footer: "<script>" }), (e: unknown) => e instanceof CrmEmailTemplateServiceError && /footer/i.test(JSON.stringify((e as { details?: unknown }).details)));
  });
});

describe("brand themes: which tenants have them", () => {
  const ids = (slug: string, name = "Some Company") => themesForTenant({ slug, name }).map((t) => t.id);

  it("gives every Allergopharma brand to a tenant whose slug starts like allergopharma, allergopharam or allergo", () => {
    for (const slug of ["allergopharma", "allergopharam", "allergo", "allergo_pharma", "allergo_pharam", "allergo-pharma", "Allergopharma-India", "allergopharma_qa"]) {
      assert.deepEqual(ids(slug), CRM_THEMES.map((t) => t.id), slug);
    }
  });

  it("also recognises the tenant by its name", () => {
    assert.equal(ids("tenant-7", "Allergopharma GmbH & Co. KG").length, CRM_THEMES.length);
    assert.equal(ids("tenant-7", "Allergo Pharma India").length, CRM_THEMES.length);
  });

  it("gives any other tenant none: it has the plain email", () => {
    for (const slug of ["hetero", "acme", "pharma-allergo", "wockhardt", "", "x_allergopharma"]) assert.deepEqual(ids(slug, "Other Co"), [], slug);
    assert.deepEqual(themesForTenant({}), []);
    assert.deepEqual(themesForTenant({ slug: null, name: null }), []);
  });

  it("suggests a theme for a brand only among the tenant's own", () => {
    assert.equal(themeForBrand("ACAROID", themesForTenant({ slug: "allergo" }))?.id, "acaroid");
    assert.equal(themeForBrand("ACAROID", themesForTenant({ slug: "hetero" })), null);
  });
});
