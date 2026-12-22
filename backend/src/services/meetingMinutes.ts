/**
 * AI-drafted MLR committee meeting minutes, plus the PDF an auditor files.
 *
 * WHAT THE MODEL IS AND IS NOT TRUSTED WITH
 * -----------------------------------------
 * The decisions, the conditions and the document identities are read from
 * review_meeting_documents and passed to the model as data — the model is asked
 * to NARRATE them, never to determine them. The rendered PDF prints the decision
 * table from the database rows directly, beside the narrative, so an auditor can
 * see at a glance whether the prose agrees with the record. If the model ever
 * drifts, the table is the authority and the disagreement is visible rather than
 * hidden.
 *
 * That is also why the minutes are not generated from the meeting's free-text
 * notes alone: the structured decisions are the evidentiary part.
 *
 * PDF PIPELINE
 * ------------
 * Same pipeline as services/mlrChecklistExport.ts and services/briefDocument.ts:
 * render HTML, hand it to LibreOffice via services/officeConversion.ts. Minutes
 * flow to an unknown page count (a meeting can have two items or fifty), which
 * is exactly the case that needs a real text layout engine rather than pdf-lib's
 * drawing primitives. One renderer, not two.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { completeText, isAiAvailable, AiUnavailableError, AI_MODEL } from "./aiClient.js";
import { convertToPdf, isOfficeConversionAvailable } from "./officeConversion.js";
import { escapeHtml } from "./mlrChecklistExport.js";
import {
  ReviewMeetingError,
  getMeeting,
  listAgenda,
  type AgendaItemRow,
  type ReviewMeetingRow,
} from "./reviewMeeting.js";

const DECISION_LABELS: Record<string, string> = {
  approved: "Approved",
  approved_with_conditions: "Approved with conditions",
  rejected: "Rejected",
  deferred: "Deferred",
};

export function decisionLabel(decision: string | null): string {
  return decision ? (DECISION_LABELS[decision] ?? decision) : "No decision recorded";
}

const MINUTES_SYSTEM_PROMPT = [
  "You write formal minutes for a pharmaceutical Medical/Legal/Regulatory (MLR) committee review meeting.",
  "You will be given the meeting's title and date, and a list of the materials reviewed with the decision the committee recorded for each, plus any discussion notes and conditions.",
  "Produce formal minutes in plain text with these sections, in this order:",
  "  1. Header — meeting title, date, and a one-line statement of purpose.",
  "  2. Documents reviewed — one short paragraph per document, naming it, summarising the discussion as recorded, and stating the decision.",
  "  3. Action items — one line per outstanding item, derived ONLY from conditions and from rejected or deferred documents.",
  "  4. Closing — a single sentence recording the number of items reviewed and the decision split.",
  "RULES YOU MUST FOLLOW:",
  "- Report only what the supplied records state. Never invent a discussion point, an attendee, a decision, a date or a clinical fact.",
  "- Never restate or paraphrase a promotional or clinical claim about a medicine. Refer to materials by their title and document number only.",
  "- If a document has no recorded discussion, write that no discussion was minuted for it.",
  "- Do not use markdown formatting, headers or bullets characters; use plain numbered and indented text.",
].join("\n");

export interface MinutesSource {
  meeting: ReviewMeetingRow;
  agenda: AgendaItemRow[];
  counts: Record<string, number>;
}

export async function loadMinutesSource(
  tdb: TenantDb,
  meetingId: number,
  userId: number,
): Promise<MinutesSource> {
  const meeting = await getMeeting(tdb, meetingId);
  if (!meeting) throw new ReviewMeetingError("meeting_not_found");
  const agenda = await listAgenda(tdb, meetingId, userId);
  const counts: Record<string, number> = {};
  for (const item of agenda) {
    const key = item.decision ?? "pending";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return { meeting, agenda, counts };
}

/** The data half of the prompt — the records the model narrates. */
export function buildMinutesPrompt(src: MinutesSource): string {
  const lines: string[] = [
    `Meeting: ${src.meeting.title}`,
    `Date: ${src.meeting.scheduled_at ?? src.meeting.created_at}`,
    `Items on the agenda: ${src.agenda.length}`,
    "",
    "Documents reviewed:",
  ];
  for (const item of src.agenda) {
    lines.push(`- Document ${item.document_number}: "${item.title}"`);
    lines.push(`  Decision: ${decisionLabel(item.decision)}`);
    if (item.conditions) lines.push(`  Conditions: ${item.conditions}`);
    if (item.decision_notes) lines.push(`  Decision notes: ${item.decision_notes}`);
    if (item.discussion_summary) lines.push(`  Discussion recorded: ${item.discussion_summary}`);
    if (!item.discussion_summary && !item.decision_notes) {
      lines.push("  Discussion recorded: none");
    }
  }
  return lines.join("\n");
}

export interface GeneratedMinutes {
  minutes: string;
  modelUsed: string;
  responseTimeMs: number;
  systemPrompt: string;
  userPrompt: string;
  counts: Record<string, number>;
}

export async function generateMeetingMinutes(
  tdb: TenantDb,
  meetingId: number,
  userId: number,
): Promise<GeneratedMinutes> {
  if (!isAiAvailable()) throw new AiUnavailableError();
  const src = await loadMinutesSource(tdb, meetingId, userId);
  if (src.agenda.length === 0) throw new ReviewMeetingError("agenda_empty");

  const userPrompt = buildMinutesPrompt(src);
  const startedAt = Date.now();
  const minutes = await completeText({
    system: MINUTES_SYSTEM_PROMPT,
    prompt: userPrompt,
    maxTokens: 2048,
  });
  const responseTimeMs = Date.now() - startedAt;

  await tdb.run(
    "UPDATE review_meetings SET ai_meeting_summary = ?, ai_minutes_generated_at = ? WHERE id = ?",
    [minutes, new Date().toISOString(), meetingId],
  );

  return {
    minutes,
    modelUsed: AI_MODEL,
    responseTimeMs,
    systemPrompt: MINUTES_SYSTEM_PROMPT,
    userPrompt,
    counts: src.counts,
  };
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

const STYLES = `
  body { font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; color: #111827; font-size: 11pt; }
  .sheet { padding: 12pt; }
  .eyebrow { text-transform: uppercase; letter-spacing: 0.08em; font-size: 8pt; color: #6b7280; margin: 0; }
  h1 { font-size: 18pt; margin: 4pt 0 2pt; }
  h2 { font-size: 12pt; margin: 16pt 0 6pt; border-bottom: 1px solid #d1d5db; padding-bottom: 3pt; }
  .subtitle { color: #374151; margin: 0 0 8pt; }
  table { border-collapse: collapse; width: 100%; font-size: 9.5pt; }
  th, td { border: 1px solid #d1d5db; padding: 4pt 6pt; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; }
  td.k { width: 30%; color: #6b7280; }
  pre.minutes { white-space: pre-wrap; font-family: inherit; font-size: 10.5pt; line-height: 1.45; margin: 0; }
  .note { color: #6b7280; font-size: 9pt; margin-top: 14pt; }
`;

export function renderMinutesHtml(src: MinutesSource, minutesText: string | null): string {
  const h = (v: unknown) => escapeHtml(v);
  const out: string[] = [];
  out.push("<!DOCTYPE html>");
  out.push('<html lang="en"><head><meta charset="utf-8" />');
  out.push(`<title>${h(`MLR Review Meeting Minutes — ${src.meeting.title}`)}</title>`);
  out.push(`<style>${STYLES}</style></head><body><div class="sheet">`);

  out.push('<p class="eyebrow">MLR Review Meeting Minutes</p>');
  out.push(`<h1>${h(src.meeting.title)}</h1>`);
  out.push(`<p class="subtitle">${h(src.meeting.scheduled_at ?? src.meeting.created_at)}</p>`);

  out.push("<h2>Decisions of record</h2>");
  out.push("<table><thead><tr><th>Document</th><th>Title</th><th>Decision</th><th>Conditions / notes</th></tr></thead><tbody>");
  for (const item of src.agenda) {
    const detail = [item.conditions, item.decision_notes].filter(Boolean).join(" — ");
    out.push(
      `<tr><td>${h(item.document_number)}</td><td>${h(item.title)}</td>` +
        `<td>${h(decisionLabel(item.decision))}</td><td>${h(detail || "—")}</td></tr>`,
    );
  }
  out.push("</tbody></table>");

  out.push("<h2>Minutes</h2>");
  if (minutesText) {
    out.push(`<pre class="minutes">${h(minutesText)}</pre>`);
    out.push(
      '<p class="note">The narrative above was drafted by an AI assistant from the decisions of record ' +
        "shown in the table. The table is the authoritative record; where the two differ, the table governs.</p>",
    );
  } else {
    out.push('<p class="subtitle">No AI minutes have been generated for this meeting.</p>');
  }

  out.push("</div></body></html>");
  return out.join("\n");
}

export async function buildMinutesPdf(
  tdb: TenantDb,
  meetingId: number,
  userId: number,
): Promise<{ filename: string; pdf: Buffer }> {
  const src = await loadMinutesSource(tdb, meetingId, userId);
  const html = renderMinutesHtml(src, src.meeting.ai_meeting_summary);

  if (!isOfficeConversionAvailable()) {
    throw new ReviewMeetingError(
      "office_conversion_unavailable",
      "PDF export needs LibreOffice, which is not installed in this environment.",
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-minutes-"));
  try {
    const stem = `meeting-minutes-${meetingId}`.replace(/[^A-Za-z0-9._-]/g, "_");
    const htmlPath = path.join(workDir, `${stem}.html`);
    fs.writeFileSync(htmlPath, html, "utf8");
    const { outputPath } = await convertToPdf(htmlPath, workDir);
    return { filename: `${stem}.pdf`, pdf: fs.readFileSync(outputPath) };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
