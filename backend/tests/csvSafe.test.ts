import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  csvCell,
  csvRow,
  isFormulaLike,
  neutraliseCsvFormula,
  neutraliseRowForCsv,
  restoreCsvFormulaPrefix,
} from "../src/lib/csvSafe.js";
import { csvEscape as reportCsvEscape, renderReportCsv } from "../src/services/reportExport.js";

describe("csvSafe: formula-injection neutralisation", () => {
  const dangerous: Array<[string, string]> = [
    ["=", '=HYPERLINK("http://x","x")'],
    ["+", "+cmd|' /C calc'!A0"],
    ["-", "-2+3+cmd|' /C calc'!A0"],
    ["@", "@SUM(A1:A2)"],
    ["TAB", "\t=1+1"],
    ["CR", "\r=1+1"],
  ];
  for (const [label, value] of dangerous) {
    it(`prefixes a cell starting with ${label}`, () => {
      assert.equal(isFormulaLike(value), true);
      assert.equal(neutraliseCsvFormula(value), `'${value}`);
      const cell = csvCell(value);
      // Whether or not RFC 4180 quoting kicks in, the first character of the
      // cell content must be the apostrophe.
      const content = cell.startsWith('"') ? cell.slice(1) : cell;
      assert.equal(content[0], "'", `cell ${JSON.stringify(cell)}`);
    });
  }

  it("quotes and doubles embedded quotes after neutralising", () => {
    assert.equal(csvCell('=HYPERLINK("http://x","x")'), `"'=HYPERLINK(""http://x"",""x"")"`);
  });

  it("CR-leading value is neutralised and quoted", () => {
    assert.equal(csvCell("\r=1+1"), `"'\r=1+1"`);
  });

  it("leaves ordinary strings alone", () => {
    for (const v of ["Zifi 200 detail aid", "a-b", "x=y", "user@example.com", "'quoted already", " =lead space"]) {
      assert.equal(isFormulaLike(v), false, v);
      assert.equal(csvCell(v), v.includes(",") ? `"${v}"` : v);
    }
  });

  it("does not touch plain numbers, including negatives", () => {
    for (const v of [-12, -0.5, 0, 42, 1e-7]) assert.equal(csvCell(v), String(v));
    for (const v of ["-12", "-0.5", "+3", "-.5", "1e-3", "-1.5E+10", "-7."]) {
      assert.equal(isFormulaLike(v), false, v);
      assert.equal(csvCell(v), v);
    }
  });

  it("neutralises things that only look numeric at the start", () => {
    for (const v of ["-1+2", "-1-cmd", "+1)", "-", "--", "-e", "- 5"]) {
      assert.equal(csvCell(v).replace(/^"/, "")[0], "'", v);
    }
  });

  it("RFC 4180 quotes commas, quotes and newlines", () => {
    assert.equal(csvCell("a,b"), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell("line1\nline2"), '"line1\nline2"');
    assert.equal(csvCell("line1\r\nline2"), '"line1\r\nline2"');
    assert.equal(csvCell("plain"), "plain");
  });

  it("null/undefined become empty cells; alwaysQuote quotes everything", () => {
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(undefined), "");
    assert.equal(csvCell(null, { alwaysQuote: true }), '""');
    assert.equal(csvCell("@x", { alwaysQuote: true }), `"'@x"`);
    assert.equal(csvCell(-3, { alwaysQuote: true }), '"-3"');
  });

  it("csvRow joins encoded cells", () => {
    assert.equal(csvRow(["=1+1", -2, "a,b", null]), `'=1+1,-2,"a,b",`);
  });

  it("neutraliseRowForCsv only rewrites formula-like strings", () => {
    assert.deepEqual(
      neutraliseRowForCsv({ a: "=x", b: -1, c: "-1", d: "ok", e: null }),
      { a: "'=x", b: -1, c: "-1", d: "ok", e: null },
    );
  });

  it("restoreCsvFormulaPrefix undoes exactly what neutralise added", () => {
    for (const v of ['=HYPERLINK("a")', "+x", "-x", "@x", "\tx", "\rx", "plain", "-5", "'kept"]) {
      assert.equal(restoreCsvFormulaPrefix(neutraliseCsvFormula(v)), v, JSON.stringify(v));
    }
    assert.equal(restoreCsvFormulaPrefix("'not a formula"), "'not a formula");
  });
});

describe("csvSafe is wired into the report CSV writer", () => {
  it("report cells are neutralised but numbers stay numeric", () => {
    assert.equal(reportCsvEscape("=1+1"), "'=1+1");
    assert.equal(reportCsvEscape(-42), "-42");
    assert.equal(reportCsvEscape(true), "Yes");
    const csv = renderReportCsv({
      columns: [{ key: "t", label: "Title" }, { key: "n", label: "Delta" }],
      rows: [{ t: '@cmd', n: -3 }],
    } as unknown as Parameters<typeof renderReportCsv>[0]);
    assert.equal(csv, "Title,Delta\n'@cmd,-3");
  });
});
