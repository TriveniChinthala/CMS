// CMS-172 — pure logic tests for the claim-scan matching engine. No database
// needed: these exercise claimScan.ts directly against synthetic PageText
// fixtures. Run with the project's normal test runner (npm test), or in
// isolation:
//   node --import tsx/esm --test tests/claimScanMatching.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  matchClaimOnPage,
  matchClaimOnPreparedPage,
  matchClaimOnStitchedPage,
  preparePage,
  computeClaimMatchIndices,
  buildMatchRegions,
  buildStitchedPage,
  buildSynonymMap,
  DEFAULT_MIN_CONFIDENCE,
  type PageText,
  type TextSpan,
} from "../src/services/claimScan.js";

// One evenly-spaced span per whitespace-delimited word, single row -- enough
// for geometry code to always find an overlapping span (never returns null
// for "no spans found") without needing a real PDF extraction.
function fakePage(pageNum: number, text: string): PageText {
  const spans: TextSpan[] = [];
  const re = /\S+/g;
  const words: { start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) words.push({ start: m.index, end: m.index + m[0].length });
  const n = Math.max(words.length, 1);
  words.forEach((w, i) => {
    spans.push({
      str: text.slice(w.start, w.end),
      start: w.start,
      end: w.end,
      x: i / n,
      y: 0.1,
      w: (1 / n) * 0.9,
      h: 0.02,
    });
  });
  return { page: pageNum, text, spans };
}

describe("claimScan matching engine (CMS-172)", () => {
  it("tolerates an inserted clause that isn't in the claim (the original bug)", () => {
    // Old rigid same-length sliding window required tokens to align at the
    // exact same relative position -- the inserted aside here shifts every
    // later token out of alignment and would have collapsed the score even
    // though nearly all the claim's wording is present, in order.
    const claim = "Zaynich reduces symptom severity within 48 hours of the first dose.";
    const page = fakePage(
      1,
      "In clinical trials, Zaynich, when administered as directed by a treating physician, " +
        "reduces symptom severity within 48 hours of the first dose in most patients.",
    );
    const m = matchClaimOnPage(claim, page);
    assert.ok(m, "expected a match despite the inserted clause");
    assert.ok(m!.confidence >= DEFAULT_MIN_CONFIDENCE, `confidence ${m!.confidence} should clear the surfaced threshold`);
    assert.ok(m!.confidence > 0.6, `confidence ${m!.confidence} should reflect that most of the claim's wording matched`);
  });

  it("still scores a verbatim, contiguous match at full confidence (no regression)", () => {
    // CMS-275 D275-1: the page used to go on with "in all patients", and the
    // claim still scored 1.0. A claim quoting only part of a page sentence is
    // now capped below auto-accept, so the verbatim case is a whole sentence.
    const claim = "Zaynich is administered as a 1-hour intravenous infusion.";
    const page = fakePage(1, "Dosage: Zaynich is administered as a 1-hour intravenous infusion. Use in all patients.");
    const m = matchClaimOnPage(claim, page);
    assert.ok(m);
    assert.equal(m!.confidence, 1);
  });

  it("brand <-> generic synonym normalization improves the score", () => {
    const claim = "Levonadifloxacin reduces bacterial load significantly within the first week of treatment.";
    const page = fakePage(1, "Emrok reduces bacterial load significantly within the first week of treatment.");
    const withoutSynonyms = matchClaimOnPage(claim, page);
    const synonyms = buildSynonymMap([{ brandName: "Emrok", moleculeName: "Levonadifloxacin" }]);
    const withSynonyms = matchClaimOnPage(claim, page, DEFAULT_MIN_CONFIDENCE, synonyms);
    assert.ok(withSynonyms);
    assert.equal(withSynonyms!.confidence, 1);
    assert.ok(
      !withoutSynonyms || withSynonyms!.confidence > withoutSynonyms.confidence,
      "synonym map should score at least as well as the un-normalized match",
    );
  });

  it("does not merge multi-word brand/generic names", () => {
    // Documented limitation: only single-token names are merged, since a
    // multi-word merge would need to remap offsets across a token span.
    const synonyms = buildSynonymMap([{ brandName: "Multi Word Brand", moleculeName: "Some Generic Name" }]);
    assert.equal(synonyms.size, 0);
  });

  it("computeClaimMatchIndices + buildMatchRegions compose to the same result matchClaimOnPreparedPage returns", () => {
    const claim = "Zaynich reduces infection severity within 48 hours of treatment.";
    const pageData = fakePage(1, "Clinical data show Zaynich reduces infection severity within 48 hours of treatment initiation.");
    const page = preparePage(pageData);

    const direct = matchClaimOnPreparedPage(claim, page);
    assert.ok(direct);

    const { pageTokenMatches } = computeClaimMatchIndices(claim, page);
    const regions = buildMatchRegions(page, pageTokenMatches);
    assert.deepEqual(regions, direct!.regions);
  });

  it("overlapping-clause double-count fix: confidence never exceeds 1.0", () => {
    // Two clauses that both target essentially the same page evidence --
    // naively summing each clause's independently-normalized score could
    // push a coincidental overlap's confidence above what the evidence
    // actually supports. Confidence must come from the DEDUPLICATED set of
    // matched claim tokens, not a per-clause sum.
    const claim = "Zaynich reduces infection severity within 48 hours. Zaynich reduces infection severity within 48 hours of treatment.";
    const page = fakePage(1, "Clinical data show Zaynich reduces infection severity within 48 hours of treatment initiation.");
    const m = matchClaimOnPage(claim, page);
    assert.ok(m);
    assert.ok(m!.confidence <= 1, `confidence ${m!.confidence} must never exceed 1.0`);
  });

  it("cross-page stitching scores a split match higher than either page alone", () => {
    const claim = "Zaynich reduces infection severity within 48 hours of treatment initiation in adult patients.";
    const pageAData = fakePage(1, "Clinical evidence: Zaynich reduces infection severity within 48 hours of");
    const pageBData = fakePage(2, "treatment initiation in adult patients across all studied regions.");

    const pageA = preparePage(pageAData);
    const pageB = preparePage(pageBData);
    const onAOnly = matchClaimOnPreparedPage(claim, pageA, 0);
    const onBOnly = matchClaimOnPreparedPage(claim, pageB, 0);
    const bestSingle = Math.max(onAOnly?.confidence ?? 0, onBOnly?.confidence ?? 0);

    const stitched = buildStitchedPage(pageA, pageB);
    const combined = matchClaimOnStitchedPage(claim, stitched, 0);
    assert.ok(combined);
    assert.ok(
      combined!.confidence > bestSingle,
      `stitched confidence ${combined!.confidence} should beat the best single page (${bestSingle})`,
    );
    assert.ok(combined!.page === 1 || combined!.page === 2, "suggestion must attribute to a real page number");
  });

  it("edge cases (empty claim, empty page, whitespace-only) do not throw", () => {
    const normalPage = fakePage(1, "Zaynich reduces infection severity within 48 hours of treatment.");
    assert.doesNotThrow(() => matchClaimOnPage("", normalPage));
    assert.equal(matchClaimOnPage("", normalPage), null);

    assert.doesNotThrow(() => matchClaimOnPage("   ", normalPage));
    assert.equal(matchClaimOnPage("   ", normalPage), null);

    const emptyPage = fakePage(1, "");
    assert.doesNotThrow(() => matchClaimOnPage("Zaynich reduces infection severity.", emptyPage));
    assert.equal(matchClaimOnPage("Zaynich reduces infection severity.", emptyPage), null);

    const whitespacePage = fakePage(1, "     ");
    assert.doesNotThrow(() => matchClaimOnPage("Zaynich reduces infection severity.", whitespacePage));
    assert.equal(matchClaimOnPage("Zaynich reduces infection severity.", whitespacePage), null);
  });
});
