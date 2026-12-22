// CMS-275 (D275-1): the roadmap promises auto-accept on an EXACT match; the
// scanner auto-links at confidence >= AUTO_ACCEPT_MIN_CONFIDENCE (0.95). That
// threshold stays, but two scoring defects made it mean something else:
//   (a) an exact sentence scored 0.86 when the page was a real PDF, because the
//       spaced-glyph repair in extractPdfText glued "In a head" into "Inahead";
//   (b) a claim that is only the first half of a longer page sentence scored
//       1.0 and would have been linked with nobody looking.
// Pure logic plus one generated PDF; no database.
import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  DEFAULT_MIN_CONFIDENCE,
  buildSynonymMap,
  extractPdfText,
  matchClaimOnPage,
  type PageText,
} from "../src/services/claimScan.js";
import { AUTO_ACCEPT_MIN_CONFIDENCE } from "../src/services/claimSuggestions.js";

function fakePage(text: string): PageText {
  const spans = [...text.matchAll(/\S+/g)].map((m, i) => ({
    str: m[0], start: m.index!, end: m.index! + m[0].length, x: i * 0.01, y: 0.1, w: 0.01, h: 0.02,
  }));
  return { page: 1, text, spans };
}

async function pdfPages(lines: string[]): Promise<PageText[]> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  lines.forEach((l, i) => page.drawText(l, { x: 40, y: 740 - i * 16, size: 10, font }));
  const file = path.join(os.tmpdir(), `claim-scoring-${process.pid}.pdf`);
  fs.writeFileSync(file, await pdf.save());
  try {
    return await extractPdfText(file);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

const synonyms = buildSynonymMap([{ brandName: "Verix", moleculeName: "verimab" }]);
const HEAD_TO_HEAD = "In a head to head study Verix lowered LDL cholesterol more than comparator statins.";
const STROKE_PAGE = "Clinical results. Verix reduces the risk of stroke by 40 percent in adults with atrial fibrillation. Talk to your doctor.";

const score = (claim: string, page: PageText) => matchClaimOnPage(claim, page, DEFAULT_MIN_CONFIDENCE, synonyms)?.confidence ?? 0;
const isSuggestionOnly = (c: number, label: string) => {
  assert.ok(c >= DEFAULT_MIN_CONFIDENCE, `${label}: ${c} should still be suggested`);
  assert.ok(c < AUTO_ACCEPT_MIN_CONFIDENCE, `${label}: ${c} must not auto-accept`);
};

describe("claim scoring for auto-accept (CMS-275 D275-1)", () => {
  it("an exact sentence in a real PDF scores 1.0 even when the page repeats its words", async () => {
    const pages = await pdfPages([
      "Head to head comparisons with statins.",
      HEAD_TO_HEAD,
      "Verix may cause serious bleeding.",
    ]);
    assert.ok(pages[0].text.includes(HEAD_TO_HEAD), `extracted text kept the sentence: ${pages[0].text}`);
    assert.equal(score(HEAD_TO_HEAD, pages[0]), 1);
  });

  it("the extractor still repairs a genuinely spaced-glyph word", async () => {
    const pages = await pdfPages(["T e c h n i c a l data on file."]);
    assert.ok(pages[0].text.startsWith("Technical data"), pages[0].text);
  });

  it("an exact sentence scores 1.0 on extracted text with repeated words", () => {
    assert.equal(score(HEAD_TO_HEAD, fakePage(`Head to head data. ${HEAD_TO_HEAD} Verix may cause serious bleeding.`)), 1);
    assert.equal(score("Verix reduces the risk of stroke by 40 percent in adults with atrial fibrillation.", fakePage(STROKE_PAGE)), 1);
  });

  it("a claim that is only the first part of a longer page sentence is suggested, not auto-accepted", () => {
    isSuggestionOnly(score("Verix reduces the risk of stroke by 40 percent", fakePage(STROKE_PAGE)), "prefix");
    isSuggestionOnly(score("In a head to head study Verix lowered LDL cholesterol", fakePage(HEAD_TO_HEAD)), "head-to-head prefix");
  });

  it("a claim that is only the last part of a longer page sentence is suggested, not auto-accepted", () => {
    isSuggestionOnly(score("the risk of stroke by 40 percent in adults with atrial fibrillation.", fakePage(STROKE_PAGE)), "suffix");
  });

  it("a different number (45 vs 40 percent) stays a suggestion", () => {
    isSuggestionOnly(score("Verix reduces the risk of stroke by 45 percent in adults with atrial fibrillation.", fakePage(STROKE_PAGE)), "45 percent");
  });

  it("a negated claim stays a suggestion", () => {
    isSuggestionOnly(score("Verix does not reduce the risk of stroke by 40 percent in adults with atrial fibrillation.", fakePage(STROKE_PAGE)), "negation");
  });
});
