// ---------------------------------------------------------------------------
// PI sections from a PI PDF — rule-based splitter.
//
// A prescribing information is one of the most regular documents there is: US
// labels number their sections ("5 WARNINGS AND PRECAUTIONS"), EU SmPCs number
// them ("4.1 Therapeutic indications"), and others use the same well-known
// names without numbers. So the PDF can be split at its headings with rules,
// and that is deliberate: no model is involved, so a reviewer can always see
// why a section starts where it does ("this line is a numbered heading"), and
// the document text never leaves the platform.
//
// Nothing here writes. It returns a PROPOSAL; routes/admin/reference/
// pi-documents.ts only saves what a person has reviewed and confirmed.
//
// The matcher is conservative on purpose. A missed heading just means two
// sections arrive merged (the reviewer can split them or add a section by
// hand); a false heading would silently cut a real section in two. So a line is
// a heading only when it is (a) a known PI heading name, or (b) a numbered
// ALL-CAPS line, and never when it is a contents-list entry (trailing page
// number) or a running header/footer.
// ---------------------------------------------------------------------------

import { extractPdfText, type PageText } from "./claimScan.js";

export interface PiLine {
  page: number;
  text: string;
  /** Normalized line height (0..1); larger for bigger type. */
  h: number;
  /** Normalized distance from the top of the page (0..1). */
  y: number;
}

export interface ProposedPiSection {
  section_code: string | null;
  section_name: string;
  content: string;
  page_start: number;
  page_end: number;
  char_count: number;
  /** Plain-language things the reviewer should look at. */
  warnings: string[];
}

export type PiLayout = "numbered" | "named" | "none";

export interface SplitResult {
  layout: PiLayout;
  /** True when sub-sections (4.1, 4.2 …) were used as sections. */
  used_subsections: boolean;
  page_count: number;
  sections: ProposedPiSection[];
  /** Whole-document observations (scanned PDF, no headings, text before the first heading). */
  notes: string[];
}

export type Granularity = "auto" | "top" | "sub";

// ---------------------------------------------------------------------------
// Lines from pdf.js text items
// ---------------------------------------------------------------------------

/** Horizontal gap (fraction of page width) that counts as a column break. */
const COLUMN_GAP = 0.03;
const SECTION_NUMBER_ONLY = /^\d{1,2}(\.\d{1,2}){0,2}[.)]?$/;

/**
 * Rebuilds visual lines from a page's positioned text items. extractPdfText
 * flattens a page to one string, which loses where lines end — and a heading
 * is a property of a LINE.
 */
export function linesFromPages(pages: PageText[]): PiLine[] {
  const out: PiLine[] = [];
  for (const pg of pages) {
    const spans = [...pg.spans].sort((a, b) => a.y - b.y || a.x - b.x);
    const lines: (typeof spans)[] = [];
    for (const s of spans) {
      const last = lines[lines.length - 1];
      if (last) {
        const ref = last[0];
        if (Math.abs(s.y - ref.y) <= Math.max(s.h, ref.h, 0.004) * 0.6) { last.push(s); continue; }
      }
      lines.push([s]);
    }
    for (const ln of lines) {
      ln.sort((a, b) => a.x - b.x);
      let text = "";
      let cellH = 0;
      let prev: (typeof ln)[number] | null = null;
      const flush = (cell: string, hh: number, yy: number) => {
        const t = cell.replace(/\s+/g, " ").trim();
        if (t) out.push({ page: pg.page, text: t, h: hh, y: yy });
      };
      for (const s of ln) {
        if (prev) {
          // A wide gap is a column break (two-column contents page, highlights).
          // Keep the columns apart, or "1 INDICATIONS AND USAGE" and the entry
          // beside it fuse into one line. A bare section number is the one
          // exception: it is separated from its title by an indent, not a column.
          const gap = s.x - (prev.x + prev.w);
          if (gap > COLUMN_GAP && !SECTION_NUMBER_ONLY.test(text.trim())) {
            flush(text, cellH, ln[0].y);
            text = ""; cellH = 0; prev = null;
          }
        }
        if (prev) {
          const between = s.start >= prev.end ? pg.text.slice(prev.end, s.start) : " ";
          // Adjacent in the source text with nothing between: glued glyphs, no space.
          text += between.length === 0 ? "" : " ";
        }
        text += s.str;
        cellH = Math.max(cellH, s.h);
        prev = s;
      }
      flush(text, cellH, ln[0].y);
    }
  }
  return out;
}

/** Drops page numbers and running headers/footers (same text near the same
 *  height on many pages), which would otherwise land inside every section. */
function stripFurniture(lines: PiLine[], pageCount: number): PiLine[] {
  const key = (l: PiLine) => `${l.text.toLowerCase().replace(/\d+/g, "#")}|${Math.round(l.y * 50)}`;
  const pagesSeen = new Map<string, Set<number>>();
  for (const l of lines) {
    if (l.y > 0.12 && l.y < 0.88) continue; // furniture lives at the page edges
    const k = key(l);
    if (!pagesSeen.has(k)) pagesSeen.set(k, new Set());
    pagesSeen.get(k)!.add(l.page);
  }
  const minPages = Math.max(3, Math.ceil(pageCount * 0.4));
  return lines.filter((l) => {
    if (/^(page\s+)?\d{1,3}(\s*(of|\/)\s*\d{1,3})?$/i.test(l.text) && (l.y <= 0.12 || l.y >= 0.88)) return false;
    if (l.y > 0.12 && l.y < 0.88) return true;
    return (pagesSeen.get(key(l))?.size ?? 0) < minPages;
  });
}

// ---------------------------------------------------------------------------
// Heading recognition
// ---------------------------------------------------------------------------

// Whole-line names a PI section is known by. Matched against a normalised line
// (lower-case, numbering and trailing colon removed, "&" -> "and").
const HEADING_VOCAB: RegExp[] = [
  /^(indications?( and usage| and use)?|therapeutic indications?|uses?)$/,
  /^(dosage|dose|posology)( and| and method of) administration$|^posology and method of administration$|^dosage$|^posology$/,
  /^dosage forms? and strengths?$|^dosage forms?$/,
  /^contra-?indications?$/,
  /^((special )?warnings?( and precautions?)?( for use)?|precautions?|boxed warning)$/,
  /^(adverse (reactions?|events?|effects?)|undesirable effects?|side effects?)$/,
  /^(drug interactions?|interactions?( with other (medicinal products|drugs)( and other forms of interaction)?)?)$/,
  /^use in specific populations$/,
  /^(fertility,? )?(pregnancy|lactation)( and (lactation|breast-?feeding))?$|^(paediatric|pediatric|geriatric) use$/,
  /^effects on ability to drive and use machines$/,
  /^over-?dos(age|e)$/,
  /^(description|composition|qualitative and quantitative composition)$/,
  /^clinical pharmacology$|^(mechanism( of action)?|pharmacodynamics?|pharmacodynamic properties|pharmacokinetics?|pharmacokinetic properties|pharmacological properties)$/,
  /^(non-?clinical toxicology|preclinical safety data|carcinogenesis.*)$/,
  /^clinical (studies|trials|efficacy|experience)$|^microbiology$/,
  /^(how supplied|storage and handling|how supplied\/? ?storage and handling|presentation|packaging|storage|shelf[- ]life|special precautions for storage|pharmaceutical (particulars|form))$/,
  /^(patient counsel+ing information|medication guide|instructions for use|patient information|package leaflet)$/,
  /^references?$/,
];

function normaliseHeading(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[*†‡]+/g, "")
    .replace(/&/g, " and ")
    .replace(/[:.]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isVocabHeading(name: string): boolean {
  const n = normaliseHeading(name);
  if (n.length < 4 || n.length > 90) return false;
  return HEADING_VOCAB.some((re) => re.test(n));
}

function isAllCapsHeading(name: string): boolean {
  const letters = name.replace(/[^A-Za-z]/g, "");
  if (letters.length < 8 || /\d/.test(name)) return false;
  const upper = letters.replace(/[^A-Z]/g, "").length;
  const words = name.trim().split(/\s+/).length;
  return upper / letters.length >= 0.9 && words <= 10 && !/[.,;]$/.test(name.trim());
}

// "5 WARNINGS", "5. WARNINGS", and the glued form real PDFs produce, "5WARNINGS".
const NUMBERED = /^(\d{1,2})(?:\.(\d{1,2}))?(?:\.(\d{1,2}))?[.)]?(?:\s+|(?=[A-Z]))(.+)$/;
const MAX_SECTION_NUMBER = 25;
// "…… 12" or " 12" at the end: a contents-list entry, not a heading.
const TOC_TAIL = /(\.{2,}|…+|\s)\s*\d{1,3}$/;

interface Candidate {
  idx: number; // index in the line array
  level: 1 | 2;
  code: string | null;
  name: string;
}

function findCandidates(lines: PiLine[]): Candidate[] {
  const out: Candidate[] = [];
  lines.forEach((l, idx) => {
    const text = l.text.trim();
    if (text.length > 110) return;
    const m = NUMBERED.exec(text);
    if (m) {
      const [, a, b, c, rest] = m;
      if (c !== undefined) return; // 5.1.2 and deeper stay inside their parent
      if (Number(a) > MAX_SECTION_NUMBER) return; // "100 MG" is not section 100
      if (TOC_TAIL.test(rest) && rest.replace(TOC_TAIL, "").trim().length > 2) return;
      const name = rest.trim();
      const level: 1 | 2 = b !== undefined ? 2 : 1;
      const strong = isVocabHeading(name);
      if (strong || (level === 1 && isAllCapsHeading(name)) || (level === 2 && isAllCapsHeading(name) && /^[A-Z]/.test(name))) {
        out.push({ idx, level, code: b !== undefined ? `${a}.${b}` : a, name });
      }
      return;
    }
    // Unnumbered: only a known PI heading name, alone on its line.
    if (TOC_TAIL.test(text) && text.replace(TOC_TAIL, "").trim().length > 2) return;
    if (isVocabHeading(text) && /^[A-Za-z]/.test(text)) out.push({ idx, level: 1, code: null, name: text });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Names and text
// ---------------------------------------------------------------------------

const SMALL = new Set(["and", "or", "of", "for", "in", "on", "the", "to", "with", "by", "a", "an", "at", "as"]);

function tidyName(raw: string): string {
  let s = raw.replace(/[*†‡]+/g, "").replace(/[:]+$/, "").replace(/\s+/g, " ").trim();
  const letters = s.replace(/[^A-Za-z]/g, "");
  const allCaps = letters.length > 0 && letters === letters.toUpperCase();
  if (allCaps) {
    s = s
      .toLowerCase()
      .split(/(\s+|\/)/)
      .map((w, i) => (i > 0 && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join("");
  }
  return s.slice(0, 200);
}

function joinLines(slice: PiLine[]): string {
  let out = "";
  let prev: PiLine | null = null;
  for (const l of slice) {
    if (!prev) { out = l.text; prev = l; continue; }
    const samePage = prev.page === l.page;
    const bigGap = samePage && l.y - prev.y > Math.max(prev.h, 0.008) * 1.9;
    if (/-$/.test(out) && /^[a-z]/.test(l.text)) out = out.slice(0, -1) + l.text; // hyphenated line break
    else if (/^(•|·|▪|-|–|\d+[.)])\s/.test(l.text) || bigGap) out += "\n" + l.text;
    else out += " " + l.text;
    prev = l;
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------
// Split
// ---------------------------------------------------------------------------

const MIN_BODY_CHARS = 40;
/** A heading with fewer characters than this under it is effectively empty (a contents-list entry). */
const EMPTY_BODY_CHARS = 15;
const LONG_SECTION_CHARS = 100_000;

function isSmpcStyle(cands: Candidate[]): boolean {
  return cands.some((c) => c.level === 2 && /^(therapeutic indications|posology)/i.test(normaliseHeading(c.name)));
}

/** Contents-list entries ("5 WARNINGS AND PRECAUTIONS ..... 3") and the
 *  "CONTENTS" caption. They are not headings (see findCandidates) and must not
 *  end up as section text either, or a highlights page that precedes the
 *  contents list would look longer than the real section. */
function dropContentsLines(lines: PiLine[]): PiLine[] {
  return lines.filter((l) => {
    const t = l.text.trim();
    if (/^(full prescribing information:?\s*)?(table of )?contents\*?$/i.test(t)) return false;
    const m = NUMBERED.exec(t);
    if (m && TOC_TAIL.test(m[4]) && /\.{2,}|…/.test(m[4])) return false;
    if (!m && TOC_TAIL.test(t) && /\.{2,}|…/.test(t) && isVocabHeading(t.replace(TOC_TAIL, ""))) return false;
    return true;
  });
}

export function splitPiLines(allLines: PiLine[], pageCount: number, granularity: Granularity = "auto"): SplitResult {
  const notes: string[] = [];
  const lines = dropContentsLines(stripFurniture(allLines, pageCount));
  const textChars = lines.reduce((n, l) => n + l.text.length, 0);
  if (pageCount > 0 && textChars < 150 * pageCount) {
    notes.push("This PDF has very little text. It may be a scan or an image-only file, which cannot be split into sections.");
  }

  let cands = findCandidates(lines);
  const numberedTop = cands.filter((c) => c.level === 1 && c.code !== null);
  // In a numbered PI the unnumbered look-alikes are the highlights page and the
  // patient leaflet ("Pregnancy", "Description of the tablet"), not sections.
  if (numberedTop.length >= 3) cands = cands.filter((c) => c.code !== null);
  const smpc = isSmpcStyle(cands);
  const wantSub = granularity === "sub" || (granularity === "auto" && smpc);
  const chosen = cands.filter((c) => c.level === 1 || wantSub);

  if (chosen.length < 2) {
    if (textChars >= 150 * Math.max(pageCount, 1)) {
      notes.push("No standard PI headings were found (for example “Indications and Usage”). This may be a leaflet or an unusual layout — add the sections by hand.");
    }
    return { layout: "none", used_subsections: false, page_count: pageCount, sections: [], notes };
  }

  // Raw sections, in document order.
  interface Raw { cand: Candidate; start: number; end: number; body: PiLine[] }
  const raws: Raw[] = chosen.map((c, i) => {
    const end = i + 1 < chosen.length ? chosen[i + 1].idx : lines.length;
    return { cand: c, start: c.idx, end, body: lines.slice(c.idx + 1, end) };
  });

  const preamble = chosen[0].idx;
  if (preamble > 0) {
    const chars = lines.slice(0, preamble).reduce((n, l) => n + l.text.length, 0);
    if (chars > 400) notes.push("Text before the first heading (title page or highlights) was left out.");
  }

  // In sub-section mode a parent whose own text is only a heading (e.g.
  // "4 CLINICAL PARTICULARS" followed straight by 4.1) is not a section.
  const kept = raws.filter((r) => {
    if (!wantSub || r.cand.level !== 1) return true;
    const next = raws[raws.indexOf(r) + 1];
    const hasChildren = next?.cand.level === 2 && next.cand.code?.startsWith(`${r.cand.code}.`);
    return !(hasChildren && joinLines(r.body).length < 120);
  });

  // A run of 4+ headings with next to nothing between them is a contents list
  // that carries no page numbers; none of them is a real section.
  const bodyLen = new Map<Raw, number>();
  for (const r of kept) bodyLen.set(r, joinLines(r.body).length);
  const inContents = new Set<Raw>();
  for (let i = 0; i < kept.length;) {
    let j = i;
    while (j < kept.length && (bodyLen.get(kept[j]) ?? 0) < EMPTY_BODY_CHARS) j++;
    if (j - i >= 4) for (let k = i; k < j; k++) inContents.add(kept[k]);
    i = Math.max(j, i + 1);
  }
  const real = kept.filter((r) => !inContents.has(r));

  // The same heading can still appear more than once (highlights page, then the
  // full text). A numbered heading is the same section wherever it appears, so
  // the LAST one wins (the body follows the front matter); unnumbered twins are matched by name and the longest text wins.
  const identity = (r: Raw) => (r.cand.code !== null ? `n:${r.cand.code}` : `t:${normaliseHeading(r.cand.name).replace(/[^a-z]/g, "")}`);
  const winner = new Map<string, Raw>();
  for (const r of real) {
    const k = identity(r);
    const cur = winner.get(k);
    if (!cur) { winner.set(k, r); continue; }
    const rl = bodyLen.get(r) ?? 0, cl = bodyLen.get(cur) ?? 0;
    // Numbered: the later occurrence is the real one (the body follows the front
    // matter), unless it is empty and the earlier one had text. "4 CONTRAINDICATIONS
    // / None." is a real, tiny section and must beat its contents-list entry.
    if (r.cand.code !== null) { if (!(rl < EMPTY_BODY_CHARS && cl >= MIN_BODY_CHARS)) winner.set(k, r); }
    else if (rl >= cl) winner.set(k, r);
  }
  const final = real.filter((r) => winner.get(identity(r)) === r);

  const usedNames = new Set<string>();
  const sections: ProposedPiSection[] = final.map((r) => {
    const content = joinLines(r.body);
    let name = tidyName(r.cand.name);
    if (usedNames.has(name.toLowerCase())) name = `${name} (${r.cand.code ?? "2"})`.slice(0, 200);
    usedNames.add(name.toLowerCase());
    const warnings: string[] = [];
    if (content.length < MIN_BODY_CHARS) warnings.push("No text was found under this heading.");
    if (content.length > LONG_SECTION_CHARS) warnings.push(`Very long (${content.length.toLocaleString("en-US")} characters). Check where it ends: a following heading may not have been recognised.`);
    const pages = [r.cand.idx, ...r.body.map((_, i) => r.start + 1 + i)].map((i) => lines[i]?.page).filter((p): p is number => !!p);
    return {
      section_code: r.cand.code,
      section_name: name,
      content,
      page_start: Math.min(...pages),
      page_end: Math.max(...pages),
      char_count: content.length,
      warnings,
    };
  });

  const layout: PiLayout = numberedTop.length >= 3 || chosen.some((c) => c.code !== null) ? "numbered" : "named";
  return { layout, used_subsections: wantSub, page_count: pageCount, sections, notes };
}

/** Reads a PI PDF from disk and proposes its sections. */
export async function proposePiSectionsFromPdf(absPath: string, granularity: Granularity = "auto"): Promise<SplitResult> {
  const pages = await extractPdfText(absPath);
  return splitPiLines(linesFromPages(pages), pages.length, granularity);
}
