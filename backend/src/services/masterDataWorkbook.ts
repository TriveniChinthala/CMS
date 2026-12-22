/**
 * Shared ExcelJS workbook writer for every Master Data Upload template.
 *
 * Catalog sheets, generic registry entities, and Users all go through this so
 * a download always looks the same: frozen header with hover notes, orange
 * required columns, in-cell dropdowns, a Reference Lists tab, and a Notes tab.
 */
import ExcelJS from "exceljs";
import type { DataValidation, Workbook, Worksheet } from "exceljs";

export const LISTS_SHEET = "Reference Lists";
export const NOTES_SHEET = "Notes";

export function isReservedSheet(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === LISTS_SHEET.toLowerCase() || n === NOTES_SHEET.toLowerCase();
}

/** Blank rows below the data that still carry dropdowns, so users can append. */
const SPARE_ROWS = 300;
/** Excel's in-cell list formula is capped at 255 characters. */
const INLINE_LIST_MAX = 200;

export interface StyledColumn {
  key: string;
  header: string;
  required?: boolean;
  help: string;
  example?: string | number;
  width?: number;
  dropdown?:
    | { type: "enum"; values: readonly string[] }
    | { type: "bool" }
    | { type: "list"; listKey: string; stop?: boolean };
}

export interface StyledSheet {
  sheetName: string;
  description?: string;
  identity?: string;
  columns: readonly StyledColumn[];
  rows: Array<Record<string, string | number>>;
  /** With no rows, leave the sheet empty instead of showing an example row (a data export of a sheet with no rows). */
  noExample?: boolean;
}

export interface StyledList {
  key: string;
  title: string;
  values: string[];
}

export interface StyledNotes {
  intro?: readonly string[];
  extra?: readonly string[];
  footerHeading?: string;
  footer?: readonly string[];
}

export function columnLetter(index0: number): string {
  let n = index0 + 1;
  let s = "";
  while (n > 0) {
    const remaining = (n - 1) % 26;
    s = String.fromCharCode(65 + remaining) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export async function buildStyledWorkbook(
  sheets: readonly StyledSheet[],
  lists: readonly StyledList[] = [],
  notes: StyledNotes = {},
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Master Data Upload";
  wb.created = new Date();

  const expandedLists = expandLongEnums(sheets, lists);
  const listRange = new Map<string, string>();
  expandedLists.forEach((list, i) => {
    if (list.values.length === 0) return;
    const letter = columnLetter(i);
    listRange.set(list.key, `'${LISTS_SHEET}'!$${letter}$2:$${letter}$${list.values.length + 1}`);
  });

  for (const sheet of sheets) {
    writeDataSheet(wb, sheet, listRange);
  }
  writeListsSheet(wb, expandedLists);
  writeNotesSheet(wb, sheets, notes);

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf as unknown as ArrayBuffer);
}

/** Long enums cannot fit in an Excel list formula — park them on Reference Lists. */
function expandLongEnums(
  sheets: readonly StyledSheet[],
  lists: readonly StyledList[],
): StyledList[] {
  const out = [...lists];
  const seen = new Set(out.map((l) => l.key));
  for (const sheet of sheets) {
    for (const c of sheet.columns) {
      if (c.dropdown?.type !== "enum") continue;
      const joined = c.dropdown.values.join(",");
      if (joined.length <= INLINE_LIST_MAX) continue;
      const key = `enum:${c.key}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, title: c.header, values: [...c.dropdown.values] });
    }
  }
  return out;
}

function writeListsSheet(wb: Workbook, lists: readonly StyledList[]): void {
  const ws = wb.addWorksheet(LISTS_SHEET);
  if (lists.length === 0) {
    ws.columns = [{ width: 80 }];
    ws.getCell(1, 1).value = "No lookup columns on this sheet — enum values use in-cell dropdowns.";
    ws.getRow(1).font = { italic: true };
    return;
  }
  ws.columns = lists.map((list) => ({
    header: list.title,
    key: list.key,
    width: Math.max(list.title.length + 4, 22),
  }));
  lists.forEach((list, i) => {
    list.values.forEach((v, row) => {
      ws.getCell(row + 2, i + 1).value = v;
    });
  });
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
}

function writeDataSheet(
  wb: Workbook,
  sheet: StyledSheet,
  listRange: Map<string, string>,
): void {
  const ws = wb.addWorksheet(sheet.sheetName.slice(0, 31));
  ws.columns = sheet.columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width ?? Math.max(c.header.length + 4, 16),
  }));

  const body = sheet.rows.length > 0 || sheet.noExample ? sheet.rows : [exampleRow(sheet)];
  for (const r of body) ws.addRow(r);

  const header = ws.getRow(1);
  header.font = { bold: true };
  header.alignment = { vertical: "middle", wrapText: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1 + body.length, column: sheet.columns.length },
  };

  sheet.columns.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.note = `${c.header}${c.required ? " (required)" : " (optional)"}\n\n${c.help}`;
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: c.required ? "FFFDE9D9" : "FFEFF3F8" },
    };

    const validation = validationFor(c, listRange);
    if (!validation) return;
    const letter = columnLetter(i);
    rangeValidations(ws).add(`${letter}2:${letter}${1 + body.length + SPARE_ROWS}`, validation);
  });
}

/** `worksheet.dataValidations` is real but absent from the exceljs typings. */
function rangeValidations(ws: Worksheet): { add(range: string, v: DataValidation): unknown } {
  return (ws as unknown as { dataValidations: { add(range: string, v: DataValidation): unknown } })
    .dataValidations;
}

function validationFor(
  c: StyledColumn,
  listRange: Map<string, string>,
): DataValidation | null {
  const d = c.dropdown;
  if (!d) return null;

  if (d.type === "bool") {
    return {
      type: "list",
      allowBlank: true,
      formulae: ['"Yes,No"'],
      showErrorMessage: true,
      errorStyle: "stop",
      errorTitle: "Not a valid value",
      error: `${c.header} must be Yes or No.`,
      showInputMessage: true,
      promptTitle: c.header,
      prompt: c.help,
    };
  }

  if (d.type === "enum") {
    const joined = d.values.join(",");
    if (joined.length > INLINE_LIST_MAX) {
      const range = listRange.get(`enum:${c.key}`);
      if (!range) return null;
      return listValidation(c, range, true);
    }
    return {
      type: "list",
      allowBlank: true,
      formulae: [`"${joined}"`],
      showErrorMessage: true,
      errorStyle: "stop",
      errorTitle: "Not a valid value",
      error: `${c.header} must be one of: ${d.values.join(", ")}.`,
      showInputMessage: true,
      promptTitle: c.header,
      prompt: c.help,
    };
  }

  const range = listRange.get(d.listKey);
  if (!range) return null;
  return listValidation(c, range, d.stop === true);
}

function listValidation(c: StyledColumn, range: string, stop: boolean): DataValidation {
  return {
    type: "list",
    allowBlank: true,
    formulae: [range],
    showErrorMessage: stop,
    errorStyle: stop ? "stop" : undefined,
    errorTitle: stop ? "Not a valid value" : undefined,
    error: stop ? `${c.header} must match a value on the Reference Lists sheet.` : undefined,
    showInputMessage: true,
    promptTitle: c.header,
    prompt: c.help,
  };
}

function exampleRow(sheet: StyledSheet): Record<string, string | number> {
  const row: Record<string, string | number> = {};
  for (const c of sheet.columns) row[c.key] = c.example ?? "";
  return row;
}

function writeNotesSheet(wb: Workbook, sheets: readonly StyledSheet[], notes: StyledNotes): void {
  const ws = wb.addWorksheet(NOTES_SHEET);
  ws.columns = [{ width: 26 }, { width: 12 }, { width: 110 }];

  const add = (a = "", b = "", c = "") => ws.addRow([a, b, c]);
  const heading = (text: string) => {
    const row = ws.addRow([text]);
    row.font = { bold: true, size: 12 };
  };

  heading("How this workbook is imported");
  const intro = notes.intro ?? [
    "This is a blank template. The data sheet shows one example row — replace it with your data.",
    "Dropdowns and the Reference Lists tab are filled from this tenant so you can pick an existing value or type a new one.",
    "Validate first: it runs the real import and rolls it back, so what it reports is exactly what would happen.",
    "A row whose identity already exists is UPDATED in place; a new identity is INSERTED. Nothing is ever deleted.",
  ];
  for (const line of intro) add("", "", line);
  add();

  sheets.forEach((sheet, i) => {
    add(`${i + 1}. ${sheet.sheetName}`, "", sheet.description ?? "");
    if (sheet.identity) add("", "Identity", sheet.identity);
    add(
      "",
      "Contents",
      sheet.rows.length === 0 && sheet.noExample
        ? "No rows yet in this tenant. Append rows to create new ones."
        : sheet.rows.length > 0
        ? `${sheet.rows.length} existing row(s) from this tenant. Use the filter arrow on a column header (Therapy Area, Brand, Status, …) to keep only the rows you want. Edit in place to update, append rows to create new ones.`
        : "Blank template — the single row shown is an example. Replace it with your data. Dropdowns still list current values from Reference Lists.",
    );
    add();
  });

  if (notes.extra && notes.extra.length > 0) {
    heading("Notes");
    for (const line of notes.extra) add("", "", line);
    add();
  }

  heading("Columns");
  const head = ws.addRow(["Sheet", "Required", "Column and rules"]);
  head.font = { bold: true };
  for (const sheet of sheets) {
    for (const c of sheet.columns) {
      add(sheet.sheetName, c.required ? "yes" : "no", `${c.header} — ${c.help}`);
    }
  }
  add();

  if (notes.footer && notes.footer.length > 0) {
    heading(notes.footerHeading ?? "Things this workbook does not do");
    for (const line of notes.footer) add("", "", line);
  }
}
