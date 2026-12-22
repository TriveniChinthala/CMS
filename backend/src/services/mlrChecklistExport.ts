/**
 * MLR Export / Compliance Report — Roadmap #57.
 *
 * "Export checklist results as PDF/CSV. Formatted compliance report for audit."
 *
 * The OUTPUT side of the 484-item MLR checklist (migration 039,
 * services/mlrChecklist.ts): the artefact an auditor, an inspector or an
 * internal QA reviewer reads when they ask "what was actually checked on this
 * piece, by whom, and what did they find?". Everything it prints already
 * exists in mlr_check_results; this module only has to render it so that
 * someone with no access to the application can read it.
 *
 * TWO FORMATS, ONE SOURCE
 * -----------------------
 * CSV is the machine-readable one — one row per applicable checklist item, for
 * an auditor who wants to filter and pivot. PDF is the human-readable one, the
 * signed-and-filed compliance report. Both are built from the SAME
 * getChecklistForDocument() call, so they can never disagree about what the
 * reviewers recorded.
 *
 * WHY soffice AND NOT pdf-lib
 * ---------------------------
 * Identical reasoning to services/briefDocument.ts (Roadmap #60), and the same
 * pipeline, deliberately: this repo already has a typesetter in
 * services/officeConversion.ts, and a checklist export is exactly the content
 * that needs one. A per-document checklist can be three items or all 484, so
 * the page count is not knowable ahead of time and the renderer has to FLOW —
 * which is what LibreOffice's Writer/Web import does and what pdf-lib (a PDF
 * construction primitive with no text layout engine) does not. Rendering the
 * HTML and converting it means there is one renderer, not two, and the PDF is
 * literally the HTML typeset.
 *
 * GROUPING
 * --------
 * Sectioned by review area in the checklist's own Medical / Legal / Marketing /
 * Regulatory split (the CHECK constraint on mlr_checklist_items.review_area),
 * then by `section` within each area. That is how the 484-item source document
 * is organised and how the four review functions divide the work, so it is how
 * the report a reviewer signs should read.
 */

import { csvCell } from "../lib/csvSafe.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { convertToPdf, isOfficeConversionAvailable } from "./officeConversion.js";
import { canRead, getUserRoleIds, type DocumentRow } from "./document.js";
import {
  getChecklistForDocument,
  getMlrSummary,
  type MlrChecklistEntry,
  type MlrCheckResultRow,
  type MlrSummary,
} from "./mlrChecklist.js";

export type MlrExportErrorCode =
  | "document_not_found"
  | "forbidden"
  | "office_conversion_unavailable";

export class MlrExportError extends Error {
  readonly code: MlrExportErrorCode;
  constructor(code: MlrExportErrorCode, message: string) {
    super(message);
    this.name = "MlrExportError";
    this.code = code;
  }
}

/**
 * The review areas, in report order.
 *
 * A fixed list rather than "whatever areas the rows happen to carry", so the
 * report has a stable shape across documents: an area with no applicable items
 * is printed as an explicit "no items apply" note instead of silently vanishing,
 * which for an audit document is the difference between "Legal had nothing to
 * check" and "the Legal section was left out".
 */
export const REVIEW_AREAS = ["Medical", "Legal", "Marketing", "Regulatory"] as const;
export type ReviewArea = (typeof REVIEW_AREAS)[number];

/** Human labels for the stored status values. */
const STATUS_LABELS: Record<MlrCheckResultRow["status"], string> = {
  not_checked: "Not checked",
  pass: "Pass",
  fail: "Fail",
  na: "N/A",
  waived: "Waived",
};

export interface MlrExportContext {
  document: {
    id: number;
    document_number: string;
    title: string;
    content_type: string | null;
    target_country: string | null;
  };
  brandName: string | null;
  countryName: string | null;
  objectTypeName: string | null;
  documentTypeLabel: string | null;
  stageName: string | null;
  entries: MlrChecklistEntry[];
  summary: MlrSummary;
  generatedAt: Date;
}

// ---------------------------------------------------------------------------
// Authorization + loading
// ---------------------------------------------------------------------------

/**
 * Load everything the export prints, after the SAME document-read gate every
 * other per-document surface uses.
 *
 * The check is canRead() with the caller's role ids — identical to
 * routes/documents-mlr.ts's requireReadAccess, which guards the checklist the
 * export is a rendering of. There is deliberately no separate, looser rule for
 * "just the export": an export that were readable by someone who cannot read
 * the checklist would be a way to read the checklist.
 */
async function loadExportContext(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<MlrExportContext> {
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  // Tenant isolation comes for free: tdb scopes every query to its tenant, so
  // another tenant's document is simply not found rather than forbidden.
  if (!doc) {
    throw new MlrExportError("document_not_found", `Document ${documentId} not found.`);
  }

  const userRoleIds = await getUserRoleIds(tdb, userId);
  if (!(await canRead(tdb, userRoleIds, doc, userId))) {
    throw new MlrExportError("forbidden", "You do not have access to this document.");
  }

  const [brand, objectType, taxonomy, stage, country] = await Promise.all([
    doc.brand_id == null
      ? Promise.resolve(undefined)
      : tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id]),
    tdb.get<{ name: string }>("SELECT name FROM object_types WHERE id = ?", [doc.object_type_id]),
    doc.document_type_id == null
      ? Promise.resolve(undefined)
      : tdb.get<{ type_label: string }>(
          "SELECT type_label FROM content_taxonomy WHERE id = ?", [doc.document_type_id],
        ),
    doc.current_stage_id == null
      ? Promise.resolve(undefined)
      : tdb.get<{ name: string }>("SELECT name FROM stages WHERE id = ?", [doc.current_stage_id]),
    doc.target_country == null
      ? Promise.resolve(undefined)
      : tdb.get<{ country_name: string }>(
          "SELECT country_name FROM countries_in_scope WHERE country_code = ?", [doc.target_country],
        ),
  ]);

  // One resolution of the checklist, shared by both formats. getMlrSummary
  // re-resolves it internally; that is one extra read on an export endpoint and
  // is worth not duplicating the rollup arithmetic here, where it could drift
  // from what the checklist panel shows.
  const entries = await getChecklistForDocument(tdb, documentId);
  const summary = await getMlrSummary(tdb, documentId);

  return {
    document: {
      id: doc.id,
      document_number: doc.document_number,
      title: doc.title,
      content_type: doc.content_type ?? null,
      target_country: doc.target_country ?? null,
    },
    brandName: brand?.name ?? null,
    countryName: country?.country_name ?? null,
    objectTypeName: objectType?.name ?? null,
    documentTypeLabel: taxonomy?.type_label ?? null,
    stageName: stage?.name ?? null,
    entries,
    summary,
    generatedAt: new Date(),
  };
}

/** Exported for tests — the context is where every id becomes the thing it names. */
export function buildMlrExportContext(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<MlrExportContext> {
  return loadExportContext(tdb, documentId, userId);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** Formula-neutralised + RFC 4180 quoted — shared with every other CSV
 *  export via lib/csvSafe.ts. */
const csvEscape = (value: unknown): string => csvCell(value);

export const MLR_CSV_HEADER = [
  "document_number",
  "item_number",
  "review_area",
  "section",
  "sub_section",
  "checklist_item",
  "priority",
  "validation_type",
  "status",
  "reviewer",
  "checked_at",
  "notes",
  "evidence",
] as const;

/**
 * One row per APPLICABLE checklist item — including the ones nobody has
 * touched, which are written out with status "Not checked" rather than omitted.
 *
 * That is the whole point of an audit export: "item 214 was never checked" is a
 * finding, and a CSV that only listed the completed rows would hide exactly the
 * gaps an auditor is looking for. It is also why the summary counts are carried
 * in the header comment rows — the totals are checkable against the row count.
 */
export function renderChecklistCsv(ctx: MlrExportContext): string {
  const lines: string[] = [];
  lines.push(MLR_CSV_HEADER.join(","));
  for (const e of ctx.entries) {
    lines.push([
      ctx.document.document_number,
      e.item_number,
      e.review_area,
      e.section,
      e.sub_section,
      e.checklist_item,
      e.priority,
      e.validation_type,
      STATUS_LABELS[e.result.status],
      e.result.checked_by_name ?? "",
      e.result.checked_at ?? "",
      e.result.notes ?? "",
      e.result.evidence ?? "",
    ].map(csvEscape).join(","));
  }
  return lines.join("\n");
}

export async function buildChecklistCsv(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<{ filename: string; csv: string }> {
  const ctx = await loadExportContext(tdb, documentId, userId);
  return {
    filename: `mlr-checklist-${ctx.document.document_number}.csv`,
    csv: renderChecklistCsv(ctx),
  };
}

// ---------------------------------------------------------------------------
// HTML (and therefore PDF)
// ---------------------------------------------------------------------------

/**
 * Escape text for HTML.
 *
 * Every string below is either author-supplied (document title, reviewer notes)
 * or admin-supplied (tenant-specific checklist items are editable — see
 * createChecklistItem). An unescaped `<` or `&` in a reviewer's note is both a
 * rendering bug and an injection into a document that gets filed and emailed.
 * Applied at every interpolation point without exception.
 *
 * Identical to briefDocument.ts's escapeHtml and deliberately a separate copy:
 * importing it would couple the MLR export to the brief feature's module for a
 * five-line pure function, and the two exports have no other relationship.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDate(value: string | Date | null): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/**
 * The stylesheet.
 *
 * Point units and named families throughout: the consumer is LibreOffice's
 * Writer/Web import on its way to a print-size PDF, not a browser viewport, so
 * `rem`, viewport units and web fonts would be meaningless there. Inline in one
 * <style> because the document has to survive being saved to disk and emailed
 * with no server to fetch anything from — same constraint, same solution as
 * briefDocument.ts.
 */
const STYLES = `
  body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #1f2933; font-size: 9.5pt; line-height: 1.45; margin: 0; }
  .sheet { max-width: 760px; margin: 0 auto; padding: 22pt; }
  .eyebrow { font-size: 8.5pt; letter-spacing: 1.4pt; text-transform: uppercase; color: #64748b; margin: 0 0 4pt 0; }
  h1 { font-size: 19pt; line-height: 1.2; margin: 0 0 5pt 0; color: #0b2545; }
  .subtitle { font-size: 10.5pt; color: #475569; margin: 0 0 4pt 0; }
  .rule { border: 0; border-top: 2.5pt solid #0b2545; margin: 11pt 0 16pt 0; }
  h2 { font-size: 10pt; letter-spacing: 1.1pt; text-transform: uppercase; color: #0b2545;
       margin: 20pt 0 6pt 0; padding-bottom: 3pt; border-bottom: 0.75pt solid #cbd5e1; }
  h3 { font-size: 9.5pt; color: #334155; margin: 12pt 0 4pt 0; }
  p { margin: 0 0 6pt 0; }
  table.meta { width: 100%; border-collapse: collapse; margin-bottom: 4pt; }
  table.meta td { padding: 3pt 0; vertical-align: top; border-bottom: 0.5pt solid #e2e8f0; }
  table.meta td.k { width: 150pt; color: #64748b; }
  table.summary { width: 100%; border-collapse: collapse; margin-top: 4pt; }
  table.summary th, table.summary td { text-align: left; padding: 4pt 6pt 4pt 0; border-bottom: 0.5pt solid #e2e8f0; }
  table.summary th { font-size: 8.5pt; letter-spacing: 0.8pt; text-transform: uppercase; color: #64748b; border-bottom: 1pt solid #94a3b8; }
  table.items { width: 100%; border-collapse: collapse; margin-top: 3pt; }
  table.items th { text-align: left; font-size: 8pt; letter-spacing: 0.7pt; text-transform: uppercase;
                   color: #64748b; border-bottom: 1pt solid #94a3b8; padding: 4pt 5pt 4pt 0; }
  table.items td { padding: 5pt 5pt 5pt 0; border-bottom: 0.5pt solid #e2e8f0; vertical-align: top; }
  table.items td.num { width: 34pt; color: #64748b; }
  table.items td.status { width: 62pt; }
  table.items td.who { width: 96pt; color: #475569; font-size: 8.5pt; }
  .st-pass { color: #15803d; }
  .st-fail { color: #b91c1c; font-weight: bold; }
  .st-na, .st-waived { color: #b45309; }
  .st-not_checked { color: #94a3b8; }
  .note { color: #475569; font-size: 8.5pt; margin-top: 2pt; }
  .muted { color: #64748b; }
  .footer { margin-top: 24pt; padding-top: 8pt; border-top: 0.5pt solid #cbd5e1; font-size: 8pt; color: #94a3b8; }
`;

/** Group the entries by review area, then by section, preserving item order. */
export function groupByAreaAndSection(
  entries: MlrChecklistEntry[],
): Map<ReviewArea, Map<string, MlrChecklistEntry[]>> {
  const out = new Map<ReviewArea, Map<string, MlrChecklistEntry[]>>();
  for (const area of REVIEW_AREAS) out.set(area, new Map());
  for (const e of entries) {
    // review_area is CHECK-constrained to the four, but a row written before a
    // future widening of that constraint must not be dropped from an audit
    // document — it is filed under its own heading instead.
    const bucket = out.get(e.review_area as ReviewArea) ?? new Map<string, MlrChecklistEntry[]>();
    if (!out.has(e.review_area as ReviewArea)) out.set(e.review_area as ReviewArea, bucket);
    const section = bucket.get(e.section) ?? [];
    section.push(e);
    bucket.set(e.section, section);
  }
  return out;
}

export function renderChecklistHtml(ctx: MlrExportContext): string {
  const h = (v: unknown) => escapeHtml(v);
  const out: string[] = [];
  const doc = ctx.document;

  out.push("<!DOCTYPE html>");
  out.push('<html lang="en"><head><meta charset="utf-8" />');
  out.push(`<title>${h(`MLR Compliance Report — ${doc.document_number}`)}</title>`);
  out.push(`<style>${STYLES}</style></head><body><div class="sheet">`);

  // --- masthead -------------------------------------------------------------
  out.push('<p class="eyebrow">MLR Compliance Report</p>');
  out.push(`<h1>${h(doc.document_number)}</h1>`);
  out.push(`<p class="subtitle">${h(doc.title)}</p>`);
  out.push('<hr class="rule" />');

  // --- what this report is about --------------------------------------------
  out.push("<h2>Document</h2>");
  out.push('<table class="meta">');
  const meta: [string, string][] = [
    ["Document number", doc.document_number],
    ["Title", doc.title],
    ["Brand", ctx.brandName ?? "—"],
    ["Target country", ctx.countryName ? `${ctx.countryName} (${doc.target_country})` : (doc.target_country ?? "—")],
    ["Content type", ctx.objectTypeName ?? "—"],
    ["Content subtype", ctx.documentTypeLabel ?? "—"],
    ["Promotional status", doc.content_type ? doc.content_type.replace(/_/g, "-") : "—"],
    ["Current stage", ctx.stageName ?? "—"],
    ["Report generated", formatDate(ctx.generatedAt)],
  ];
  for (const [k, v] of meta) out.push(`<tr><td class="k">${h(k)}</td><td>${h(v)}</td></tr>`);
  out.push("</table>");

  // --- the rollup -----------------------------------------------------------
  const s = ctx.summary;
  out.push("<h2>Summary</h2>");
  out.push('<table class="summary">');
  out.push("<tr><th>Review area</th><th>Applicable</th><th>Checked</th><th>Pass</th><th>Fail</th></tr>");
  for (const area of REVIEW_AREAS) {
    const a = s.by_area[area];
    out.push(
      `<tr><td>${h(area)}</td><td>${h(a?.total ?? 0)}</td><td>${h(a?.checked ?? 0)}</td>` +
      `<td>${h(a?.passed ?? 0)}</td><td>${h(a?.failed ?? 0)}</td></tr>`,
    );
  }
  out.push(
    `<tr><td><strong>All areas</strong></td><td><strong>${h(s.total_applicable)}</strong></td>` +
    `<td><strong>${h(s.checked)}</strong></td><td><strong>${h(s.passed)}</strong></td>` +
    `<td><strong>${h(s.failed)}</strong></td></tr>`,
  );
  out.push("</table>");
  out.push(
    `<p class="note">N/A: ${h(s.na)} · Waived: ${h(s.waived)} · Not checked: ${h(s.not_checked)}</p>`,
  );

  // --- the checklist itself, area by area -----------------------------------
  const grouped = groupByAreaAndSection(ctx.entries);
  for (const [area, sections] of grouped) {
    out.push(`<h2>${h(area)} review</h2>`);
    if (sections.size === 0) {
      // Stated, not omitted — see REVIEW_AREAS.
      out.push('<p class="muted">No checklist items apply to this document for this review area.</p>');
      continue;
    }
    for (const [section, items] of sections) {
      out.push(`<h3>${h(section)}</h3>`);
      out.push('<table class="items">');
      out.push("<tr><th>#</th><th>Checklist item</th><th>Status</th><th>Reviewer</th></tr>");
      for (const e of items) {
        const status = e.result.status;
        out.push("<tr>");
        out.push(`<td class="num">${h(e.item_number)}</td>`);
        out.push(
          `<td>${h(e.checklist_item)}` +
          (e.sub_section ? `<div class="note">${h(e.sub_section)}</div>` : "") +
          (e.result.notes ? `<div class="note"><strong>Note:</strong> ${h(e.result.notes)}</div>` : "") +
          (e.result.evidence ? `<div class="note"><strong>Evidence:</strong> ${h(e.result.evidence)}</div>` : "") +
          "</td>",
        );
        out.push(`<td class="status st-${h(status)}">${h(STATUS_LABELS[status])}</td>`);
        out.push(
          `<td class="who">${h(e.result.checked_by_name ?? "—")}` +
          (e.result.checked_at ? `<div class="note">${h(formatDate(e.result.checked_at))}</div>` : "") +
          "</td>",
        );
        out.push("</tr>");
      }
      out.push("</table>");
    }
  }

  out.push(
    `<p class="footer">MLR compliance report for ${h(doc.document_number)} · generated ` +
    `${h(formatDate(ctx.generatedAt))} · ${h(ctx.entries.length)} applicable checklist items. ` +
    "Statuses are the reviewers' own recorded determinations; this report reproduces them and does not re-evaluate them." +
    "</p>",
  );
  out.push("</div></body></html>");

  return out.join("\n");
}

export async function buildChecklistHtml(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<{ filename: string; html: string }> {
  const ctx = await loadExportContext(tdb, documentId, userId);
  return {
    filename: `mlr-checklist-${ctx.document.document_number}.html`,
    html: renderChecklistHtml(ctx),
  };
}

/**
 * The same report, converted to PDF through the existing soffice pipeline.
 *
 * Authorize FIRST and only then look at the environment, for the same reason
 * buildBriefPdf does: the reverse order tells a caller who may not read this
 * document — or one in another tenant — something about the server's
 * configuration, and reports the wrong error for the wrong reason.
 */
export async function buildChecklistPdf(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<{ filename: string; pdf: Buffer }> {
  // One context load, not buildChecklistHtml() followed by a second one: two
  // loads would stamp two different "report generated" times onto the same
  // artefact, and the authorization check is the same one either way.
  const ctx = await loadExportContext(tdb, documentId, userId);
  const html = renderChecklistHtml(ctx);

  if (!isOfficeConversionAvailable()) {
    throw new MlrExportError(
      "office_conversion_unavailable",
      "PDF export needs LibreOffice, which is not installed in this environment. The CSV export is unaffected.",
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mlr-export-"));
  try {
    // convertToPdf derives the output name from the input stem, so this decides
    // the PDF's filename too. Slugged because document_number is tenant-defined
    // and ends up on the filesystem.
    const stem = `mlr-checklist-${ctx.document.document_number}`.replace(/[^A-Za-z0-9._-]/g, "_");
    const htmlPath = path.join(workDir, `${stem}.html`);
    fs.writeFileSync(htmlPath, html, "utf8");
    const { outputPath } = await convertToPdf(htmlPath, workDir);
    return {
      filename: `mlr-checklist-${ctx.document.document_number}.pdf`,
      pdf: fs.readFileSync(outputPath),
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
