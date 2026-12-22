/**
 * Brief Document Formatter — Roadmap #60.
 *
 * "Generate formatted brief as HTML/PDF document. Professional layout with all
 *  sections."
 *
 * Renders a `briefs` row (Roadmap #58) as a standalone, self-contained
 * document: the thing an author prints, emails to an agency, or attaches to a
 * kickoff. It is the OUTPUT side of the brief, and its whole job is to be
 * readable by someone who has never seen this application.
 *
 * WHY soffice AND NOT pdf-lib
 * ---------------------------
 * pdf-lib IS already a dependency, and is used in services/dam/export-engine.ts
 * — but only to wrap a raster image into a single-page PDF. It is a primitive
 * PDF construction library: it has no text layout engine, no flow, no
 * pagination. Producing "professional layout with all sections" from it would
 * mean hand-writing line breaking, widow control and page-break logic for
 * content whose length is unknown ahead of time (a brief can carry two claims
 * or twenty), which is building a typesetter.
 *
 * This codebase already HAS a typesetter: services/officeConversion.ts shells
 * out to `soffice --headless --convert-to pdf`, with binary detection, a
 * per-conversion profile directory so parallel conversions do not fight over
 * a locked profile, and a hard timeout. LibreOffice opens HTML through its
 * Writer/Web filter, so the same pipeline that converts an uploaded .docx
 * converts this renderer's HTML — the PDF is simply the HTML, typeset.
 *
 * So there is ONE renderer, not two. The HTML export and the PDF export cannot
 * disagree about what a brief says, because the PDF is made from the HTML.
 * Adding puppeteer or playwright for this would have meant a headless browser
 * download in every environment for a feature that prints one page of text.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { convertToPdf, isOfficeConversionAvailable } from "./officeConversion.js";
import { fetchClaimPiReferences } from "./briefGenerator.js";
import {
  getEffectiveFieldRequirements,
  getBriefTypeGuidanceForDocumentType,
  type BriefFieldKey,
} from "./briefTypeGuidance.js";
import { getBrief, type BriefRow } from "./briefs.js";

export class BriefDocumentError extends Error {
  code: "office_conversion_unavailable";
  constructor(code: "office_conversion_unavailable", message: string) {
    super(message);
    this.name = "BriefDocumentError";
    this.code = code;
  }
}

/**
 * Escape text for HTML.
 *
 * Non-optional, not a nicety: every string in a brief is author-supplied, and
 * claim text comes from the claims library where an unescaped `<` or `&` is
 * both a rendering bug and an injection into a document that gets emailed to
 * an agency. Applied at every interpolation point below without exception.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface BriefDocumentContext {
  brief: BriefRow;
  brandName: string | null;
  countryName: string | null;
  objectTypeName: string | null;
  documentTypeLabel: string | null;
  typeCode: string | null;
  channelGuidance: string | null;
  complianceReminders: string | null;
  hidden: Set<BriefFieldKey>;
  claims: {
    id: number;
    claim_text: string;
    claim_type: string;
    approval_status: string;
    piReference: string | null;
  }[];
  documentNumber: string | null;
  authorName: string | null;
}

/**
 * Gather everything the document shows, resolving every id to the thing it
 * names. A brief that printed "claim 42" instead of the claim would be useless
 * to the agency it is sent to, which is the specific failure this avoids.
 */
async function loadContext(tdb: TenantDb, brief: BriefRow): Promise<BriefDocumentContext> {
  const [brand, objectType, taxonomy, author] = await Promise.all([
    brief.brand_id == null
      ? Promise.resolve(undefined)
      : tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [brief.brand_id]),
    brief.object_type_id == null
      ? Promise.resolve(undefined)
      : tdb.get<{ name: string }>("SELECT name FROM object_types WHERE id = ?", [brief.object_type_id]),
    brief.document_type_id == null
      ? Promise.resolve(undefined)
      : tdb.get<{ type_code: string; type_label: string }>(
          "SELECT type_code, type_label FROM content_taxonomy WHERE id = ?", [brief.document_type_id],
        ),
    tdb.get<{ name: string | null }>("SELECT name FROM users WHERE id = ?", [brief.created_by]),
  ]);

  const country = brief.country_code == null
    ? undefined
    : await tdb.get<{ country_name: string }>(
        "SELECT country_name FROM countries_in_scope WHERE country_code = ?", [brief.country_code],
      );

  // Real claim text, its type and its PI reference where one exists — the same
  // claim_pi_sections join generateFromBrief uses, reused rather than
  // re-queried so the brief document cites what the draft would cite.
  let claims: BriefDocumentContext["claims"] = [];
  if (brief.claim_ids.length > 0) {
    const rows = await tdb.all<{ id: number; claim_text: string; claim_type: string; approval_status: string }>(
      "SELECT id, claim_text, claim_type, approval_status FROM claims WHERE id = ANY(?)",
      [brief.claim_ids],
    );
    const piRefs = await fetchClaimPiReferences(tdb, brief.claim_ids);
    // Ordered as the author selected them, not as Postgres returned them.
    claims = brief.claim_ids
      .map((id) => rows.find((r) => r.id === id))
      .filter((r): r is NonNullable<typeof r> => !!r)
      .map((r) => {
        const ref = piRefs.find((p) => p.claimId === r.id);
        return {
          ...r,
          piReference: ref
            ? `${ref.sectionName}${ref.pageReference ? `, ${ref.pageReference}` : ""}`
            : null,
        };
      });
  }

  const documentRow = brief.resulting_document_id == null
    ? undefined
    : await tdb.get<{ document_number: string }>(
        "SELECT document_number FROM documents WHERE id = ?", [brief.resulting_document_id],
      );

  const guidance = brief.document_type_id == null
    ? null
    : (await getBriefTypeGuidanceForDocumentType(tdb, brief.document_type_id)).guidance;
  const requirements = getEffectiveFieldRequirements(guidance);
  const hidden = new Set<BriefFieldKey>(
    (Object.keys(requirements) as BriefFieldKey[]).filter((k) => requirements[k] === "hidden"),
  );

  return {
    brief,
    brandName: brand?.name ?? null,
    countryName: country?.country_name ?? null,
    objectTypeName: objectType?.name ?? null,
    documentTypeLabel: taxonomy?.type_label ?? null,
    typeCode: taxonomy?.type_code ?? null,
    channelGuidance: guidance?.channel_guidance ?? null,
    complianceReminders: guidance?.compliance_reminders ?? null,
    hidden,
    claims,
    documentNumber: documentRow?.document_number ?? null,
    authorName: author?.name ?? null,
  };
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toISOString().slice(0, 10);
}

function specLabel(key: string): string {
  return key.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * The stylesheet.
 *
 * Point units and named families throughout, because the consumer is
 * LibreOffice's Writer/Web import on its way to a print-size PDF, not a
 * browser viewport — `rem`, viewport units and a web font would all be
 * meaningless or unavailable there. Everything is inline in one <style>: the
 * document has to survive being saved to disk and emailed, with no server to
 * fetch anything from.
 */
const STYLES = `
  body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #1f2933; font-size: 10.5pt; line-height: 1.5; margin: 0; }
  .sheet { max-width: 720px; margin: 0 auto; padding: 24pt; }
  .eyebrow { font-size: 8.5pt; letter-spacing: 1.4pt; text-transform: uppercase; color: #64748b; margin: 0 0 4pt 0; }
  h1 { font-size: 21pt; line-height: 1.2; margin: 0 0 6pt 0; color: #0b2545; }
  .subtitle { font-size: 11pt; color: #475569; margin: 0 0 4pt 0; }
  .rule { border: 0; border-top: 2.5pt solid #0b2545; margin: 12pt 0 18pt 0; }
  h2 { font-size: 10pt; letter-spacing: 1.1pt; text-transform: uppercase; color: #0b2545;
       margin: 22pt 0 7pt 0; padding-bottom: 3pt; border-bottom: 0.75pt solid #cbd5e1; }
  p { margin: 0 0 7pt 0; }
  .meta { width: 100%; border-collapse: collapse; margin-bottom: 4pt; }
  .meta td { padding: 3.5pt 0; vertical-align: top; border-bottom: 0.5pt solid #e2e8f0; }
  .meta td.k { width: 150pt; color: #64748b; }
  table.claims { width: 100%; border-collapse: collapse; margin-top: 4pt; }
  table.claims th { text-align: left; font-size: 8.5pt; letter-spacing: 0.8pt; text-transform: uppercase;
                    color: #64748b; border-bottom: 1pt solid #94a3b8; padding: 4pt 6pt 4pt 0; }
  table.claims td { padding: 6pt 6pt 6pt 0; border-bottom: 0.5pt solid #e2e8f0; vertical-align: top; }
  table.claims td.type { width: 78pt; color: #475569; text-transform: capitalize; }
  table.claims td.ref { width: 130pt; color: #64748b; font-size: 9pt; }
  .messages { margin: 0; padding-left: 14pt; }
  .messages li { margin-bottom: 4pt; }
  .lead { font-size: 12pt; color: #0b2545; margin-bottom: 9pt; }
  .muted { color: #64748b; }
  .note { background: #f1f5f9; border-left: 2.5pt solid #94a3b8; padding: 8pt 10pt; margin-top: 6pt; }
  .note .note-title { font-size: 8.5pt; letter-spacing: 0.9pt; text-transform: uppercase; color: #475569; margin-bottom: 3pt; }
  .footer { margin-top: 26pt; padding-top: 8pt; border-top: 0.5pt solid #cbd5e1; font-size: 8.5pt; color: #94a3b8; }
`;

/**
 * Render the brief as a complete, standalone HTML document.
 *
 * Every section the feature asks for is present — basics, audience, key
 * messages, claims with their real text, creative direction, specs — except
 * where the content type HIDES the field, in which case the section is omitted
 * rather than printed empty. A brief document that showed "Supporting
 * messages: —" for a social post would be reporting the absence of something
 * the author was deliberately never asked for.
 */
export function renderBriefHtml(ctx: BriefDocumentContext): string {
  const b = ctx.brief;
  const h = (v: unknown) => escapeHtml(v);
  const out: string[] = [];

  const title = b.key_messages.primary?.trim() || `Creative brief ${b.id}`;

  out.push("<!DOCTYPE html>");
  out.push('<html lang="en"><head><meta charset="utf-8" />');
  out.push(`<title>${h(`Creative Brief — ${ctx.brandName ?? "Untitled"}`)}</title>`);
  out.push(`<style>${STYLES}</style></head><body><div class="sheet">`);

  // --- masthead ------------------------------------------------------------
  out.push('<p class="eyebrow">Creative Brief</p>');
  out.push(`<h1>${h(ctx.brandName ?? "Untitled brief")}${ctx.documentTypeLabel ? ` — ${h(ctx.documentTypeLabel)}` : ""}</h1>`);
  out.push(`<p class="subtitle">${h(title)}</p>`);
  out.push('<hr class="rule" />');

  // --- basics --------------------------------------------------------------
  out.push("<h2>Basics</h2>");
  out.push('<table class="meta">');
  const meta: [string, string][] = [
    ["Brand", ctx.brandName ?? "—"],
    ["Target country", ctx.countryName ? `${ctx.countryName} (${b.country_code})` : (b.country_code ?? "—")],
    ["Content type", ctx.objectTypeName ?? "—"],
    ["Content subtype", ctx.documentTypeLabel ?? "—"],
    ["Status", b.status === "submitted" ? "Submitted" : "Draft"],
    ["Prepared by", ctx.authorName ?? "—"],
    ["Created", formatDate(b.created_at)],
    ["Submitted", formatDate(b.submitted_at)],
  ];
  if (ctx.documentNumber) meta.push(["Generated document", ctx.documentNumber]);
  for (const [k, v] of meta) out.push(`<tr><td class="k">${h(k)}</td><td>${h(v)}</td></tr>`);
  out.push("</table>");

  // --- audience ------------------------------------------------------------
  const audienceRows: [string, string | null | undefined][] = [
    ["Specialty", ctx.hidden.has("audience_specialty") ? undefined : b.audience.specialty],
    ["Segment", ctx.hidden.has("audience_segment") ? undefined : b.audience.segment],
    ["Geography", ctx.hidden.has("audience_geography") ? undefined : b.audience.geography],
  ];
  const shownAudience = audienceRows.filter(([, v]) => v !== undefined);
  if (shownAudience.length > 0) {
    out.push("<h2>Audience</h2>");
    out.push('<table class="meta">');
    for (const [k, v] of shownAudience) {
      out.push(`<tr><td class="k">${h(k)}</td><td>${h(v || "—")}</td></tr>`);
    }
    out.push("</table>");
  }

  // --- key messages ---------------------------------------------------------
  out.push("<h2>Key messages</h2>");
  if (!ctx.hidden.has("primary_message")) {
    out.push(`<p class="lead">${h(b.key_messages.primary || "—")}</p>`);
  }
  if (!ctx.hidden.has("supporting_messages")) {
    const supporting = b.key_messages.supporting ?? [];
    if (supporting.length > 0) {
      out.push('<ul class="messages">');
      for (const m of supporting) out.push(`<li>${h(m)}</li>`);
      out.push("</ul>");
    } else {
      out.push('<p class="muted">No supporting messages.</p>');
    }
  }

  // --- claims ---------------------------------------------------------------
  if (!ctx.hidden.has("claim_ids")) {
    out.push("<h2>Approved claims</h2>");
    if (ctx.claims.length === 0) {
      out.push('<p class="muted">No claims selected for this brief.</p>');
    } else {
      out.push('<table class="claims">');
      out.push("<tr><th>Type</th><th>Claim</th><th>PI reference</th></tr>");
      for (const c of ctx.claims) {
        out.push(
          `<tr><td class="type">${h(c.claim_type.replace(/_/g, " "))}</td>` +
          `<td>${h(c.claim_text)}</td>` +
          `<td class="ref">${h(c.piReference ?? "—")}</td></tr>`,
        );
      }
      out.push("</table>");
      out.push('<p class="muted" style="font-size:9pt;margin-top:6pt">' +
        "Claim text is reproduced verbatim from the approved claims library and must not be paraphrased." +
        "</p>");
    }
  }

  // --- creative direction ---------------------------------------------------
  if (!ctx.hidden.has("creative_direction")) {
    out.push("<h2>Creative direction</h2>");
    const creative = b.creative_direction?.trim();
    if (creative) {
      // Author-entered prose: preserve the paragraph breaks they typed.
      for (const para of creative.split(/\n{2,}/)) {
        out.push(`<p>${h(para).replace(/\n/g, "<br />")}</p>`);
      }
    } else {
      out.push('<p class="muted">—</p>');
    }
  }

  // --- specs ----------------------------------------------------------------
  out.push("<h2>Specifications</h2>");
  const specEntries = Object.entries(b.specs);
  if (specEntries.length === 0) {
    out.push('<p class="muted">—</p>');
  } else {
    out.push('<table class="meta">');
    for (const [k, v] of specEntries) {
      out.push(`<tr><td class="k">${h(specLabel(k))}</td><td>${h(v)}</td></tr>`);
    }
    out.push("</table>");
  }

  // --- guidance carried onto the page ---------------------------------------
  // The tenant's own channel guidance and compliance reminders (Roadmap #59)
  // travel WITH the brief, so an agency reading the PDF sees the same context
  // the author saw in the wizard rather than only the answers it produced.
  if (ctx.channelGuidance || ctx.complianceReminders) {
    out.push("<h2>Guidance for this format</h2>");
    if (ctx.channelGuidance) out.push(`<p>${h(ctx.channelGuidance)}</p>`);
    if (ctx.complianceReminders) {
      out.push('<div class="note"><div class="note-title">Compliance reminders</div>');
      out.push(`<p style="margin:0">${h(ctx.complianceReminders)}</p></div>`);
    }
  }

  out.push(`<p class="footer">Brief #${h(b.id)} · generated ${formatDate(new Date().toISOString())} · ` +
    "This brief is an input to Medical, Legal and Regulatory review; it is not itself an approved document.</p>");
  out.push("</div></body></html>");

  return out.join("\n");
}

export interface BriefDocumentResult {
  filename: string;
  html: string;
}

/** Load, authorize and render one brief as HTML. */
export async function buildBriefHtml(
  tdb: TenantDb,
  briefId: number,
  userId: number,
): Promise<BriefDocumentResult> {
  // getBrief enforces canReadBrief — tenant admin, creator, or a reader of the
  // generated document. The formatted output is exactly as visible as the
  // brief itself, with no second, looser rule for "just the export".
  const brief = await getBrief(tdb, briefId, userId);
  const ctx = await loadContext(tdb, brief);
  return { filename: `brief-${briefId}.html`, html: renderBriefHtml(ctx) };
}

/**
 * The same document, converted to PDF through the existing soffice pipeline.
 *
 * Writes the rendered HTML to a private temp directory, hands it to
 * convertToPdf() — the identical call path an uploaded .docx takes — and
 * returns the bytes. The temp directory is removed on every exit path.
 */
export async function buildBriefPdf(
  tdb: TenantDb,
  briefId: number,
  userId: number,
): Promise<{ filename: string; pdf: Buffer }> {
  // Authorize FIRST, and only then look at the environment. The reverse order
  // tells a caller who may not read this brief — or a caller in another tenant
  // asking about a brief that is not theirs — something about the server's
  // configuration, and reports the wrong error for the wrong reason.
  const { html } = await buildBriefHtml(tdb, briefId, userId);

  if (!isOfficeConversionAvailable()) {
    throw new BriefDocumentError(
      "office_conversion_unavailable",
      "PDF export needs LibreOffice, which is not installed in this environment. The HTML export is unaffected.",
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "brief-pdf-"));
  try {
    // convertToPdf derives the output name from the input stem, so this
    // decides the PDF's filename too.
    const htmlPath = path.join(workDir, `brief-${briefId}.html`);
    fs.writeFileSync(htmlPath, html, "utf8");
    const { outputPath } = await convertToPdf(htmlPath, workDir);
    return { filename: `brief-${briefId}.pdf`, pdf: fs.readFileSync(outputPath) };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Exported for tests — building the context is where the id-to-text resolution happens. */
export async function buildBriefContextForTest(tdb: TenantDb, brief: BriefRow): Promise<BriefDocumentContext> {
  return loadContext(tdb, brief);
}
