import "./helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { proposePiSectionsFromPdf, splitPiLines, type PiLine } from "../src/services/piSectionSplitter.js";

// Splitting a PI PDF into sections, rule-based. These tests build real PDFs and
// push them through the same extraction the app uses, so line reconstruction
// and heading rules are both exercised. Everything is synthetic text.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-split-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** pages: each page is a list of body lines. Header/footer are optional furniture. */
async function makePdf(pages: string[][], opts: { furniture?: boolean; gapAfter?: Set<string> } = {}): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  pages.forEach((lines, pi) => {
    const page = doc.addPage([595, 842]);
    if (opts.furniture) {
      page.drawText("Emrok Prescribing Information", { x: 50, y: 822, size: 9, font });
      page.drawText(`Page ${pi + 1} of ${pages.length}`, { x: 50, y: 20, size: 9, font });
    }
    let y = 780;
    for (const l of lines) {
      // "left || right" draws a second column, as on a two-column contents page.
      const [left, right] = l.split(" || ");
      page.drawText(left, { x: 50, y, size: 11, font });
      if (right) page.drawText(right, { x: 330, y, size: 11, font });
      y -= opts.gapAfter?.has(l) ? 30 : 16;
    }
  });
  const p = path.join(tmp, `t${++n}.pdf`);
  fs.writeFileSync(p, await doc.save());
  return p;
}

const names = (r: { sections: { section_name: string }[] }) => r.sections.map((s) => s.section_name);

describe("PI section splitter", () => {
  it("splits a US-style numbered PI, ignoring the contents list, highlights duplicates and page furniture", async () => {
    const pdf = await makePdf([
      [
        "HIGHLIGHTS OF PRESCRIBING INFORMATION",
        "INDICATIONS AND USAGE",
        "Emrok is indicated for adults with type 2 diabetes.",
        "FULL PRESCRIBING INFORMATION: CONTENTS",
        "1 INDICATIONS AND USAGE ........ 2",
        "2 DOSAGE AND ADMINISTRATION ........ 2",
        "5 WARNINGS AND PRECAUTIONS ........ 3",
      ],
      [
        "1 INDICATIONS AND USAGE",
        "Emrok is indicated as an adjunct to diet and exercise to improve glycaemic control in adults with type 2 diabetes mellitus.",
        "2 DOSAGE AND ADMINISTRATION",
        "The recommended dose of Emrok is 10 mg once daily in the morning, with or without food.",
        "3 CONTRAINDICATIONS",
        "Emrok is contraindicated in patients with a history of serious hypersensitivity to emrokinib.",
      ],
      [
        "5 WARNINGS AND PRECAUTIONS",
        "5.1 Volume depletion",
        "Emrok can cause intravascular volume depletion. Assess volume status before starting treatment.",
        "5.2 Ketoacidosis",
        "Ketoacidosis has been reported in patients treated with SGLT2 inhibitors.",
        "6 ADVERSE REACTIONS",
        "The most common adverse reactions were genital mycotic infections and urinary tract infections.",
      ],
      [
        "14 CLINICAL STUDIES",
        "In Study EMR-301, Emrok 10 mg reduced HbA1c by 1.2% versus placebo at Week 24.",
      ],
    ], { furniture: true });

    const r = await proposePiSectionsFromPdf(pdf);
    assert.equal(r.layout, "numbered");
    assert.deepEqual(names(r), [
      "Indications and Usage", "Dosage and Administration", "Contraindications",
      "Warnings and Precautions", "Adverse Reactions", "Clinical Studies",
    ]);
    const ind = r.sections[0];
    assert.equal(ind.section_code, "1");
    // the full-text version won over the shorter highlights one
    assert.match(ind.content, /adjunct to diet and exercise/);
    // contents-list lines and running header/footer are not content
    for (const s of r.sections) {
      assert.doesNotMatch(s.content, /Prescribing Information/);
      assert.doesNotMatch(s.content, /Page \d of 4/);
      assert.doesNotMatch(s.content, /\.{4,}/);
    }
    // sub-sections stay inside their parent in the default (US) mode
    const warn = r.sections.find((s) => s.section_name === "Warnings and Precautions")!;
    assert.match(warn.content, /5\.1 Volume depletion/);
    assert.match(warn.content, /Ketoacidosis has been reported/);
    assert.equal(r.used_subsections, false);
    assert.equal(warn.page_start, 3);
    assert.deepEqual(r.sections.flatMap((s) => s.warnings), []);
  });

  it("uses EU SmPC sub-sections (4.1, 4.2 …) as sections and drops the empty parent heading", async () => {
    const pdf = await makePdf([[
      "4 CLINICAL PARTICULARS",
      "4.1 Therapeutic indications",
      "Emrok is indicated for the treatment of adults with type 2 diabetes mellitus.",
      "4.2 Posology and method of administration",
      "The recommended dose is 10 mg once daily.",
      "4.3 Contraindications",
      "Hypersensitivity to the active substance.",
      "4.8 Undesirable effects",
      "Very common: genital mycotic infections.",
      "5 PHARMACOLOGICAL PROPERTIES",
      "5.1 Pharmacodynamic properties",
      "Emrokinib inhibits SGLT2 in the proximal renal tubule.",
    ]]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.equal(r.used_subsections, true);
    assert.deepEqual(names(r), [
      "Therapeutic indications", "Posology and method of administration", "Contraindications",
      "Undesirable effects", "Pharmacodynamic properties",
    ]);
    assert.deepEqual(r.sections.map((s) => s.section_code), ["4.1", "4.2", "4.3", "4.8", "5.1"]);

    // asking for top-level only keeps the parents (and the children become text)
    const top = await proposePiSectionsFromPdf(pdf, "top");
    assert.equal(top.used_subsections, false);
    assert.deepEqual(top.sections.map((s) => s.section_code), ["4", "5"]);
    assert.match(top.sections[0].content, /4\.1 Therapeutic indications/);
  });

  it("recognises unnumbered headings by their well-known names (Indian PI / product monograph style)", async () => {
    const pdf = await makePdf([[
      "Composition",
      "Each film-coated tablet contains emrokinib 10 mg.",
      "Indications",
      "Emrok is indicated in adults with type 2 diabetes mellitus.",
      "Mechanism",
      "Emrokinib inhibits SGLT2 in the proximal renal tubule, reducing renal glucose reabsorption.",
      "Dosage and Administration",
      "One 10 mg tablet once daily, preferably in the morning.",
      "Contraindications",
      "Known hypersensitivity to any component of the product.",
      "Adverse Reactions",
      "Genital mycotic infections were the most commonly reported events.",
    ]]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.equal(r.layout, "named");
    assert.deepEqual(names(r), ["Composition", "Indications", "Mechanism", "Dosage and Administration", "Contraindications", "Adverse Reactions"]);
    assert.ok(r.sections.every((s) => s.section_code === null));
  });

  it("does not treat a sentence that merely starts with a heading word as a heading", async () => {
    const pdf = await makePdf([[
      "Indications",
      "Indications for use are listed below. Dosage and administration follow the label.",
      "Contraindications",
      "None known.",
      "Dosage and administration of Emrok is discussed elsewhere in this document.",
      "Adverse Reactions",
      "Mild nausea was reported by some patients in the study population overall.",
    ]]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.deepEqual(names(r), ["Indications", "Contraindications", "Adverse Reactions"]);
    assert.match(r.sections[1].content, /Dosage and administration of Emrok is discussed/);
  });

  it("returns no sections, with a clear note, for a leaflet that has no PI headings", async () => {
    const pdf = await makePdf([[
      "Emrok: broad-spectrum activity against gram-positive bacteria, including MRSA and VRSA.",
      "Matching PK of oral and IV formulations enables an easy parenteral to oral switch.",
      "Not a substrate of the NorA efflux pump, so fewer resistance concerns in clinical use.",
      "No drug accumulation over multiple doses and no dose adjustment needed in most patients.",
      "Rapid bactericidal action against key respiratory pathogens, with a high clinical success rate.",
      "Safe for prolonged use, with no reports of neutropenia, thrombocytopenia or nephrotoxicity.",
      "Over 100,000 patients have been treated safely in routine practice across many hospitals.",
    ]]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.equal(r.layout, "none");
    assert.equal(r.sections.length, 0);
    assert.match(r.notes.join(" "), /No standard PI headings/);
  });

  it("says so when the PDF has almost no text (scanned or image-only)", async () => {
    const pdf = await makePdf([["1"], ["2"], ["3"]]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.equal(r.sections.length, 0);
    assert.match(r.notes.join(" "), /very little text/);
  });

  it("warns about a heading with no text under it, and makes duplicate names unique", async () => {
    const pdf = await makePdf([[
      "1 INDICATIONS AND USAGE",
      "Emrok is indicated for adults with type 2 diabetes mellitus as an adjunct to diet and exercise.",
      "2 DOSAGE AND ADMINISTRATION",
      "3 CONTRAINDICATIONS",
      "Known hypersensitivity to emrokinib or to any excipient of the product, as listed above.",
    ]]);
    const r = await proposePiSectionsFromPdf(pdf);
    const dose = r.sections.find((s) => s.section_name === "Dosage and Administration")!;
    assert.match(dose.warnings.join(" "), /No text was found/);
    assert.deepEqual(r.sections.find((s) => s.section_name === "Contraindications")!.warnings, []);
  });

  it("copes with real-world PI quirks: glued numbers, a two-column contents page without page numbers, a one-word section, patient-leaflet words", async () => {
    const pdf = await makePdf([
      [
        "FULL PRESCRIBING INFORMATION: CONTENTS",
        "1INDICATIONS AND USAGE || 8.6 Renal Impairment",
        "2DOSAGE AND ADMINISTRATION || 8.7 Hepatic Impairment",
        "4CONTRAINDICATIONS || 12.1 Mechanism of Action",
        "5WARNINGS AND PRECAUTIONS || 13.1 Carcinogenesis",
        "6ADVERSE REACTIONS || 14.1 Clinical Study A",
        "7DRUG INTERACTIONS || 14.2 Clinical Study B",
      ],
      [
        "1 INDICATIONS AND USAGE",
        "Emrok is indicated for adults with type 2 diabetes mellitus as an adjunct to diet and exercise.",
        "2DOSAGE AND ADMINISTRATION",
        "The recommended dose is 10 mg once daily in the morning, with or without food, at any time of day.",
        "4CONTRAINDICATIONS",
        "None.",
        "5WARNINGS AND PRECAUTIONS",
        "5.1 Volume depletion",
        "Emrok can cause intravascular volume depletion; assess volume status before starting treatment.",
        "6ADVERSE REACTIONS",
        "The most common adverse reactions were genital mycotic infections and urinary tract infections.",
        "7DRUG INTERACTIONS",
        "Concomitant use with diuretics may increase the risk of volume depletion; monitor closely.",
      ],
      [
        "Patient Information",
        "Pregnancy",
        "Tell your doctor if you are pregnant or plan to become pregnant while taking this medicine.",
      ],
    ]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.equal(r.layout, "numbered");
    assert.deepEqual(r.sections.map((s) => s.section_code), ["1", "2", "4", "5", "6", "7"]);
    // the contents-list entries did not win, and "None." is a real section
    assert.equal(r.sections.find((s) => s.section_code === "4")!.content, "None.");
    assert.match(r.sections.find((s) => s.section_code === "2")!.content, /10 mg once daily/);
    // patient-leaflet words are not sections in a numbered PI, and stay out of the last section's name list
    assert.ok(!names(r).includes("Pregnancy"));
    assert.doesNotMatch(r.sections.find((s) => s.section_code === "1")!.content, /Renal Impairment/);
  });

  it("title-cases names around a slash", async () => {
    const pdf = await makePdf([[
      "1 INDICATIONS AND USAGE",
      "Emrok is indicated for adults with type 2 diabetes mellitus as an adjunct to diet and exercise.",
      "16 HOW SUPPLIED/STORAGE AND HANDLING",
      "Emrok tablets are supplied as 10 mg film-coated tablets in blister packs of 30 tablets each.",
      "17 PATIENT COUNSELING INFORMATION",
      "Advise the patient to read the patient information leaflet before starting treatment.",
    ]]);
    const r = await proposePiSectionsFromPdf(pdf);
    assert.deepEqual(names(r), ["Indications and Usage", "How Supplied/Storage and Handling", "Patient Counseling Information"]);
  });

  it("joins hyphenated line breaks and keeps bullets on their own lines", () => {
    const L = (text: string, y: number): PiLine => ({ page: 1, text, h: 0.012, y });
    const r = splitPiLines([
      L("1 INDICATIONS AND USAGE", 0.10),
      L("Emrok is indicated for the treat-", 0.13),
      L("ment of adults with type 2 diabetes.", 0.15),
      L("• First bullet point of the list", 0.17),
      L("• Second bullet point of the list", 0.19),
      L("2 DOSAGE AND ADMINISTRATION", 0.25),
      L("The recommended dose is 10 mg once daily in the morning.", 0.28),
    ], 1);
    assert.match(r.sections[0].content, /treatment of adults/);
    assert.match(r.sections[0].content, /diabetes\.\n• First bullet point of the list\n• Second bullet/);
  });

  it("splitPiLines leaves text before the first heading out and says so", () => {
    const L = (text: string, y: number): PiLine => ({ page: 1, text, h: 0.012, y });
    const filler = "Title page text about the product and its manufacturer. ".repeat(12);
    const r = splitPiLines([
      L(filler, 0.1),
      L("1 INDICATIONS AND USAGE", 0.3),
      L("Emrok is indicated for adults with type 2 diabetes mellitus in combination with diet.", 0.33),
      L("2 DOSAGE AND ADMINISTRATION", 0.4),
      L("The recommended dose is 10 mg once daily in the morning, with or without food.", 0.43),
    ], 1);
    assert.equal(r.sections.length, 2);
    assert.match(r.notes.join(" "), /before the first heading/);
  });
});
