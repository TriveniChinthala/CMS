/**
 * CSV cell encoding shared by every CSV this backend emits.
 *
 * Two jobs, in this order:
 *
 * 1. Formula-injection neutralisation (CWE-1236, OWASP "CSV Injection").
 *    Spreadsheet apps evaluate a cell whose text starts with = + - @ TAB or CR
 *    as a formula, so a document title like `=HYPERLINK("http://x","x")`
 *    exported verbatim becomes a live link/command when the CSV is opened.
 *    Per OWASP we prefix such a cell with a single quote `'`, which makes
 *    Excel/LibreOffice/Sheets treat it as text.
 *
 *    Numbers are deliberately NOT touched: a cell that is entirely a plain
 *    decimal number ("-12", "-0.5", "+3", "1e-3") cannot carry a formula, and
 *    prefixing it would turn every negative number in a report into text.
 *    Anything else starting with a trigger character ("-1+2", "-cmd|...",
 *    "@SUM(A1)") is neutralised.
 *
 * 2. RFC 4180 quoting: wrap in double quotes when the cell contains a quote,
 *    comma, CR or LF, doubling embedded quotes. Writers that historically
 *    quoted every cell can pass { alwaysQuote: true } to keep their format.
 *
 * Importers that read our own CSVs back (master data) use
 * restoreCsvFormulaPrefix() so an export -> edit -> import round trip does
 * not accumulate apostrophes.
 */

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** True when `s` would be interpreted as a formula by a spreadsheet app. */
export function isFormulaLike(s: string): boolean {
  return FORMULA_TRIGGER.test(s) && !PLAIN_NUMBER.test(s);
}

/** Prefix a formula-like string with `'`; everything else is returned unchanged. */
export function neutraliseCsvFormula(s: string): string {
  return isFormulaLike(s) ? `'${s}` : s;
}

/** Inverse of neutraliseCsvFormula for values read back from our own exports. */
export function restoreCsvFormulaPrefix(s: string): string {
  return s.length > 1 && s[0] === "'" && isFormulaLike(s.slice(1)) ? s.slice(1) : s;
}

export interface CsvCellOptions {
  /** Quote every cell, not only those that need it. */
  alwaysQuote?: boolean;
}

/**
 * Encode one value as a CSV cell: null/undefined -> "", everything else via
 * String(), then formula-neutralised, then RFC 4180-quoted.
 */
export function csvCell(value: unknown, opts: CsvCellOptions = {}): string {
  const raw = value == null ? "" : String(value);
  const s = neutraliseCsvFormula(raw);
  if (opts.alwaysQuote || /[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** One CSV record (no trailing newline). */
export function csvRow(values: readonly unknown[], opts: CsvCellOptions = {}): string {
  return values.map((v) => csvCell(v, opts)).join(",");
}

/**
 * Neutralise every string value of a plain row object. For writers that hand
 * rows to a library CSV serialiser (SheetJS sheet_to_csv) rather than
 * encoding cells themselves; the library still does the quoting.
 */
export function neutraliseRowForCsv<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === "string" ? neutraliseCsvFormula(v) : v;
  }
  return out as T;
}
