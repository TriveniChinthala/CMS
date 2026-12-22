/**
 * Rendering a report run to CSV and PDF — Roadmap #69.
 *
 * Split out from services/reportBuilder.ts (which builds and runs the query)
 * so that the scheduled-delivery job (Roadmap #101) can import the RENDERERS
 * without pulling the HTTP-shaped plumbing along with them, and so the
 * question "what does a report contain" stays in one file while "what does a
 * report look like" lives in another.
 *
 * WHY soffice AND NOT A NEW PDF DEPENDENCY
 * ----------------------------------------
 * Same reasoning, same pipeline, as services/briefDocument.ts (Roadmap #60) and
 * services/mlrChecklistExport.ts (Roadmap #57): this repo already has a
 * typesetter in services/officeConversion.ts, and a report is exactly the
 * content that needs one. A report can be 3 rows or 5000, so the page count is
 * not knowable ahead of time and the renderer has to FLOW — which is what
 * LibreOffice's Writer/Web import does and what a PDF construction primitive
 * with no text-layout engine does not. Rendering HTML and converting it means
 * there is one renderer, not two, and the PDF is literally the HTML typeset.
 *
 * Both formats are rendered from the SAME ReportResult, so they can never
 * disagree about what the query returned.
 */

import { csvCell } from "../lib/csvSafe.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { convertToPdf, isOfficeConversionAvailable } from "./officeConversion.js";
import { entityLabel, type ReportResult } from "./reportBuilder.js";

export class ReportExportError extends Error {
  constructor(public readonly code: "office_conversion_unavailable", message: string) {
    super(message);
    this.name = "ReportExportError";
  }
}

/**
 * Formula-neutralised + RFC 4180 quoted via lib/csvSafe.ts — the same encoder
 * every CSV this application emits uses. Numeric cells (including negatives)
 * are left as numbers.
 */
export function csvEscape(value: unknown): string {
  return csvCell(formatCell(value));
}

/**
 * One rendering of a cell, shared by CSV and HTML so a number never prints
 * differently in the two formats.
 *
 * NULL becomes the empty string in CSV terms (an em dash would be data, not
 * absence); the HTML renderer substitutes a visible dash of its own.
 */
function formatCell(value: unknown): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

/** Header row from the run's own column list, then one row per result row. */
export function renderReportCsv(result: ReportResult): string {
  const lines: string[] = [];
  lines.push(result.columns.map((c) => csvEscape(c.label)).join(","));
  for (const row of result.rows) {
    lines.push(result.columns.map((c) => csvEscape(row[c.key])).join(","));
  }
  return lines.join("\n");
}

/**
 * Escape text for HTML.
 *
 * Every string below is author-supplied — document titles, claim text, brand
 * names, a report name the user typed. An unescaped `<` or `&` in a document
 * title is both a rendering bug and an injection into a file that gets saved to
 * disk and EMAILED (Roadmap #101 attaches these). Applied at every
 * interpolation point without exception.
 *
 * A separate copy from mlrChecklistExport.ts's, for the reason that file gives
 * about its own copy: importing it would couple two unrelated exports for a
 * five-line pure function.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Point units and named families throughout: the consumer is LibreOffice's
 * Writer/Web import on its way to a print-size PDF, not a browser viewport, so
 * `rem`, viewport units and web fonts would be meaningless there. Inline in one
 * <style> because the document has to survive being saved to disk and emailed
 * with no server to fetch anything from.
 */
const STYLES = `
  body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #1f2933; font-size: 9pt; line-height: 1.4; margin: 0; }
  .sheet { max-width: 760px; margin: 0 auto; padding: 22pt; }
  .eyebrow { font-size: 8.5pt; letter-spacing: 1.4pt; text-transform: uppercase; color: #64748b; margin: 0 0 4pt 0; }
  h1 { font-size: 18pt; line-height: 1.2; margin: 0 0 5pt 0; color: #0b2545; }
  .subtitle { font-size: 10pt; color: #475569; margin: 0 0 4pt 0; }
  .rule { border: 0; border-top: 2.5pt solid #0b2545; margin: 11pt 0 14pt 0; }
  table.meta { width: 100%; border-collapse: collapse; margin-bottom: 12pt; }
  table.meta td { padding: 3pt 0; vertical-align: top; border-bottom: 0.5pt solid #e2e8f0; }
  table.meta td.k { width: 150pt; color: #64748b; }
  table.rows { width: 100%; border-collapse: collapse; margin-top: 4pt; }
  table.rows th { text-align: left; font-size: 8pt; letter-spacing: 0.7pt; text-transform: uppercase;
                  color: #64748b; border-bottom: 1pt solid #94a3b8; padding: 4pt 6pt 4pt 0; }
  table.rows td { padding: 4pt 6pt 4pt 0; border-bottom: 0.5pt solid #e2e8f0; vertical-align: top; }
  .muted { color: #94a3b8; }
  .footer { margin-top: 20pt; padding-top: 8pt; border-top: 0.5pt solid #cbd5e1; font-size: 8pt; color: #94a3b8; }
`;

export interface ReportRenderContext {
  reportName: string;
  result: ReportResult;
  generatedAt: Date;
  /** Who the run was executed as — the rows are THEIR view (see reportBuilder). */
  runByName?: string | null;
}

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function renderReportHtml(ctx: ReportRenderContext): string {
  const h = escapeHtml;
  const r = ctx.result;
  const out: string[] = [];

  out.push("<!DOCTYPE html>");
  out.push('<html lang="en"><head><meta charset="utf-8" />');
  out.push(`<title>${h(ctx.reportName)}</title>`);
  out.push(`<style>${STYLES}</style></head><body><div class="sheet">`);

  out.push('<p class="eyebrow">Report</p>');
  out.push(`<h1>${h(ctx.reportName)}</h1>`);
  out.push(`<p class="subtitle">${h(entityLabel(r.entity))}${r.grouped ? " — grouped summary" : ""}</p>`);
  out.push('<hr class="rule" />');

  out.push('<table class="meta">');
  const meta: Array<[string, string]> = [
    ["Data set", entityLabel(r.entity)],
    ["Rows", r.grouped ? `${r.rows.length} group(s) of ${r.total}` : `${r.rows.length} of ${r.total}`],
    ["Generated", formatDate(ctx.generatedAt)],
  ];
  // Stated explicitly on the artefact, because a PDF gets filed and forwarded
  // and its rows are one particular person's view of the library — see
  // services/reportBuilder.ts on why two people's runs differ legitimately.
  if (ctx.runByName) meta.push(["Run as", ctx.runByName]);
  if (r.truncated) {
    meta.push(["Note", `Truncated to the first ${r.row_limit} rows.`]);
  }
  for (const [k, v] of meta) out.push(`<tr><td class="k">${h(k)}</td><td>${h(v)}</td></tr>`);
  out.push("</table>");

  if (r.rows.length === 0) {
    out.push('<p class="muted">No rows matched this report.</p>');
  } else {
    out.push('<table class="rows"><tr>');
    for (const c of r.columns) out.push(`<th>${h(c.label)}</th>`);
    out.push("</tr>");
    for (const row of r.rows) {
      out.push("<tr>");
      for (const c of r.columns) {
        const cell = formatCell(row[c.key]);
        out.push(cell === "" ? '<td class="muted">—</td>' : `<td>${h(cell)}</td>`);
      }
      out.push("</tr>");
    }
    out.push("</table>");
  }

  out.push(
    `<p class="footer">${h(ctx.reportName)} · generated ${h(formatDate(ctx.generatedAt))} · ` +
    `${h(r.rows.length)} row(s). Rows reflect the content the running user is permitted to see.</p>`,
  );
  out.push("</div></body></html>");
  return out.join("\n");
}

/** Slug a user-chosen report name into something safe on a filesystem. */
export function reportFileStem(reportName: string): string {
  const slug = reportName.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return slug || "report";
}

/**
 * The same report, converted to PDF through the existing soffice pipeline.
 *
 * Unlike buildChecklistPdf there is no authorization step here: the caller has
 * already run the report, and runReport is where access was decided. This
 * function only renders what it is given.
 */
export async function renderReportPdf(ctx: ReportRenderContext): Promise<Buffer> {
  if (!isOfficeConversionAvailable()) {
    throw new ReportExportError(
      "office_conversion_unavailable",
      "PDF export needs LibreOffice, which is not installed in this environment. The CSV export is unaffected.",
    );
  }
  const html = renderReportHtml(ctx);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "report-export-"));
  try {
    // convertToPdf derives the output name from the input stem.
    const stem = reportFileStem(ctx.reportName);
    const htmlPath = path.join(workDir, `${stem}.html`);
    fs.writeFileSync(htmlPath, html, "utf8");
    const { outputPath } = await convertToPdf(htmlPath, workDir);
    return fs.readFileSync(outputPath);
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
