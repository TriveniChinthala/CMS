/**
 * The email design model (migration 168): rows -> columns -> blocks, stored as JSON.
 *
 * This is the contract between the visual builder (frontend/src/components/email-builder/) and the compiler
 * (compile.ts). The server owns it: every save and every publish is parsed and validated here, so a hand-crafted
 * request can never smuggle markup or moves past the builder's rules. Email clients cannot place elements freely
 * (Outlook ignores positioning), so the model is a flowed stack on purpose: blocks move between rows and columns,
 * never to coordinates.
 *
 * Locks are the compliance story: a library author can fix a block's content, style, position or presence, and a
 * draft made from the layout (Phase 4) must keep every locked property. validateAgainstBase enforces that on the
 * server; the builder's padlocks are only a mirror of it.
 */
import { findStorageAddresses, describeStorageAddresses } from "../crmStorageAddress.js";
import { extractTokens } from "../emailTemplates.js";
import { unsupportedTokens, unsupportedTokensMessage } from "../crmTemplateTokens.js";
import { blockPictures, cleanEmailHtml, MAX_BLOCK_CSS, MAX_IMPORT_HTML } from "./htmlImport.js";
import { isEmailFont, type EmailFont } from "./fonts.js";

export const DESIGN_SCHEMA_VERSION = 1;
export const EMAIL_WIDTH = 600;
/** Gmail clips an email near 102 KB; warn well before, refuse at the cliff. */
export const HTML_WARN_BYTES = 80 * 1024;
export const HTML_MAX_BYTES = 100 * 1024;
export const MAX_ROWS = 60;
export const MAX_BLOCKS = 200;
export const MAX_DESIGN_JSON = 400 * 1024;

export const BLOCK_TYPES = [
  "logo", "hero", "headline", "text", "image", "button", "divider", "spacer", "attachments", "mandatory", "footer",
  // Plan Phase 5: pasted HTML, cleaned on every parse (htmlImport.ts).
  "html",
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export interface BlockLock {
  /** The words and pictures cannot change. */
  content?: boolean;
  /** Colours, sizes and alignment cannot change. */
  style?: boolean;
  /** The block cannot be moved. */
  move?: boolean;
  /** The block cannot be removed. */
  remove?: boolean;
}

export interface EmailBlock {
  id: string;
  type: BlockType;
  lock?: BlockLock;
  /** The block must exist and not be empty for the layout to publish. */
  required?: boolean;
  // Content fields by type (unused ones stay undefined):
  /** logo / image / hero: the picture's CMS path (/api/public-asset/... or /api/public-brand/...). */
  src?: string | null;
  alt?: string;
  /** image / logo: display width in px (capped at 600). */
  width?: number;
  align?: "left" | "center" | "right";
  /** image / button: where a click goes (https, mailto or tel). */
  href?: string | null;
  /** headline / hero claim / button label. */
  text?: string;
  /** hero: the smaller line under the claim. */
  subtext?: string;
  /** text / mandatory: limited HTML (sanitised at compile). */
  html?: string;
  /** spacer: height in px (4-120). */
  height?: number;
  /** footer: up to 4 short lines. */
  lines?: string[];
  /** html: the pasted email's own styles (mobile @media rules), placed in the email's <head>. */
  css?: string;
}

export interface EmailColumn {
  /** Percent of the row, 10-100; a row's columns sum to 100. */
  width: number;
  blocks: EmailBlock[];
}

export interface EmailRow {
  id: string;
  /** Row background: 'none' | 'primary' | a hex colour. */
  background?: string;
  columns: EmailColumn[];
  lock?: BlockLock;
}

export interface EmailDesignSettings {
  /** Brand colour (bands, buttons). */
  primary: string;
  /** Text on the brand colour. */
  onPrimary: string;
  /** Body text colour. */
  ink: string;
  /** Page background behind the 600 px email. */
  background: string;
  font: EmailFont;
}

export interface EmailDesign {
  schemaVersion: number;
  settings: EmailDesignSettings;
  rows: EmailRow[];
}

export interface DesignIssue {
  /** 'block' refuses publish (and a CRM submit later); 'warn' only tells. */
  level: "block" | "warn";
  /** Machine key, stable for tests and the builder's issue list. */
  key: string;
  message: string;
  /** The block or row the issue points at, for "jump to" in the builder. */
  blockId?: string;
}

export const DEFAULT_SETTINGS: EmailDesignSettings = {
  primary: "#0f766e",
  onPrimary: "#ffffff",
  ink: "#1f2937",
  background: "#f3f4f6",
  font: "gothic",
};

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
/** A picture must be a CMS-served path, never an outside or storage address. */
const IMAGE_PATH_RE = /^\/api\/(public-asset|public-brand)\/[A-Za-z0-9._-]+$/;

const isHex = (v: unknown): v is string => typeof v === "string" && HEX_RE.test(v);

function str(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/**
 * Parse untrusted JSON into a canonical EmailDesign, dropping everything the model does not know. Throws on
 * anything that cannot be a design at all; shape problems that a person should fix come back from validateDesign.
 */
export function parseDesign(raw: unknown): EmailDesign {
  if (typeof raw === "string") {
    if (raw.length > MAX_DESIGN_JSON) throw new Error(`The design is larger than ${Math.round(MAX_DESIGN_JSON / 1024)} KB.`);
    raw = JSON.parse(raw);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The design must be a JSON object.");
  const d = raw as Record<string, unknown>;
  if (Number(d.schemaVersion) !== DESIGN_SCHEMA_VERSION) {
    throw new Error(`Unknown design schemaVersion ${String(d.schemaVersion)} (this server knows ${DESIGN_SCHEMA_VERSION}).`);
  }
  const s = (d.settings ?? {}) as Record<string, unknown>;
  const settings: EmailDesignSettings = {
    primary: isHex(s.primary) ? s.primary : DEFAULT_SETTINGS.primary,
    onPrimary: isHex(s.onPrimary) ? s.onPrimary : DEFAULT_SETTINGS.onPrimary,
    ink: isHex(s.ink) ? s.ink : DEFAULT_SETTINGS.ink,
    background: isHex(s.background) ? s.background : DEFAULT_SETTINGS.background,
    font: isEmailFont(s.font) ? s.font : "gothic",
  };
  const rawRows = Array.isArray(d.rows) ? d.rows : [];
  if (rawRows.length > MAX_ROWS) throw new Error(`A design can have at most ${MAX_ROWS} rows.`);
  const rows: EmailRow[] = rawRows.map((r0) => {
    const r = (r0 ?? {}) as Record<string, unknown>;
    const cols = (Array.isArray(r.columns) ? r.columns : []).slice(0, 3).map((c0) => {
      const c = (c0 ?? {}) as Record<string, unknown>;
      const blocks = (Array.isArray(c.blocks) ? c.blocks : []).map(parseBlock).filter((b): b is EmailBlock => b !== null);
      return { width: Math.min(100, Math.max(10, Math.round(Number(c.width)) || 100)), blocks };
    });
    // Canonical form: no keys with empty values, so a design round-trips byte-identically.
    const out: EmailRow = {
      id: ID_RE.test(str(r.id, 40)) ? str(r.id, 40) : "",
      columns: cols.length > 0 ? cols : [{ width: 100, blocks: [] }],
    };
    const background = str(r.background, 20);
    if (background) out.background = background;
    const lock = parseLock(r.lock);
    if (lock) out.lock = lock;
    return out;
  });
  return { schemaVersion: DESIGN_SCHEMA_VERSION, settings, rows };
}

function parseLock(raw: unknown): BlockLock | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const l = raw as Record<string, unknown>;
  const lock: BlockLock = {};
  if (l.content === true) lock.content = true;
  if (l.style === true) lock.style = true;
  if (l.move === true) lock.move = true;
  if (l.remove === true) lock.remove = true;
  return Object.keys(lock).length > 0 ? lock : undefined;
}

function parseBlock(raw: unknown): EmailBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const type = b.type as BlockType;
  if (!(BLOCK_TYPES as readonly string[]).includes(type)) return null;
  // Canonical form: no keys with empty values, so a design round-trips byte-identically.
  const out: EmailBlock = {
    id: ID_RE.test(str(b.id, 40)) ? str(b.id, 40) : "",
    type,
    ...(b.required === true && type !== "mandatory" && type !== "footer" ? { required: true } : {}),
  };
  const lock = parseLock(b.lock);
  if (lock) out.lock = lock;
  const align = b.align === "left" || b.align === "right" ? b.align : b.align === "center" ? "center" : undefined;
  switch (type) {
    case "logo":
    case "image":
      out.src = str(b.src, 300) || null;
      out.alt = str(b.alt, 200);
      out.width = Math.min(EMAIL_WIDTH, Math.max(24, Math.round(Number(b.width)) || (type === "logo" ? 200 : EMAIL_WIDTH)));
      out.align = align ?? (type === "logo" ? "left" : "center");
      if (type === "image") {
        const href = str(b.href, 500);
        if (href) out.href = href;
      }
      break;
    case "hero":
      out.src = str(b.src, 300) || null;
      out.alt = str(b.alt, 200);
      out.text = str(b.text, 200);
      out.subtext = str(b.subtext, 300);
      break;
    case "headline":
      out.text = str(b.text, 300);
      break;
    case "text":
    case "mandatory":
      out.html = str(b.html, 40000);
      break;
    case "button": {
      out.text = str(b.text, 120);
      const href = str(b.href, 500);
      if (href) out.href = href;
      out.align = align ?? "left";
      break;
    }
    case "spacer":
      out.height = Math.min(120, Math.max(4, Math.round(Number(b.height)) || 16));
      break;
    case "divider":
    case "attachments":
      break;
    case "footer":
      out.lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 4).map((l) => str(l, 200)).filter(Boolean);
      out.src = str(b.src, 300) || null;
      out.alt = str(b.alt, 200);
      break;
    case "html": {
      // Cleaned on EVERY parse — a save can never carry what the import would have removed.
      let cleaned = { html: "", css: "" };
      try {
        cleaned = cleanEmailHtml(str(b.html, MAX_IMPORT_HTML), { css: str(b.css, MAX_BLOCK_CSS * 2) });
      } catch {
        /* too large or unreadable: an empty block, reported by validateDesign */
      }
      out.html = cleaned.html;
      if (cleaned.css) out.css = cleaned.css;
      break;
    }
  }
  return out;
}

export const allBlocks = (design: EmailDesign): EmailBlock[] =>
  design.rows.flatMap((r) => r.columns.flatMap((c) => c.blocks));

const visibleText = (design: EmailDesign): string =>
  allBlocks(design)
    .map((b) => [b.text, b.subtext, b.html, b.href, b.alt, ...(b.lines ?? [])].filter(Boolean).join("\n"))
    .join("\n");

/** Structural and compliance checks. 'block' issues refuse publish; 'warn' issues only tell. */
export function validateDesign(design: EmailDesign, fieldKeys: string[] = []): DesignIssue[] {
  const issues: DesignIssue[] = [];
  const add = (level: DesignIssue["level"], key: string, message: string, blockId?: string) =>
    issues.push({ level, key, message, ...(blockId ? { blockId } : {}) });

  const blocks = allBlocks(design);
  if (blocks.length > MAX_BLOCKS) add("block", "too_many_blocks", `A design can have at most ${MAX_BLOCKS} blocks.`);

  // Ids must exist and be unique: locks and "jump to issue" depend on them.
  const seen = new Set<string>();
  for (const item of [...design.rows, ...blocks]) {
    if (!item.id) { add("block", "missing_id", "Every row and block needs an id (the builder sets them)."); continue; }
    if (seen.has(item.id)) add("block", "duplicate_id", `The id "${item.id}" is used twice.`);
    seen.add(item.id);
  }

  for (const row of design.rows) {
    const total = row.columns.reduce((n, c) => n + c.width, 0);
    if (row.columns.length > 1 && Math.abs(total - 100) > 1) {
      add("block", "column_widths", `A row's columns must fill it (these sum to ${total}%).`, row.id);
    }
    if (row.background && row.background !== "none" && row.background !== "primary" && !HEX_RE.test(row.background)) {
      add("block", "bad_color", `"${row.background}" is not a colour the email can carry (use a #rrggbb value).`, row.id);
    }
  }

  // Mandatory information and Footer are optional blocks like any other (a pasted email often carries its own
  // legal text and footer). Only an empty one that is there is worth a word.
  for (const b of blocks) {
    if (b.type === "mandatory" && !(b.html ?? "").replace(/<[^>]+>/g, "").trim()) {
      add("warn", "mandatory_empty", "The Mandatory information block is empty.", b.id);
    }
    if (b.type === "footer" && (b.lines ?? []).length === 0) {
      add("warn", "footer_empty", "The Footer block has no lines.", b.id);
    }
  }
  if (blocks.filter((b) => b.type === "attachments").length > 1) {
    add("block", "attachments_twice", "Only one Attached documents block is allowed.");
  }

  for (const b of blocks) {
    // Pictures come only from the CMS: the asset library's published email copies or the built-in brand files.
    for (const src of [b.src]) {
      if (src && !IMAGE_PATH_RE.test(src)) {
        add("block", "image_not_cms", `A picture must come from the asset library (got "${src.slice(0, 60)}").`, b.id);
      }
    }
    if ((b.type === "image" || b.type === "logo" || b.type === "hero") && b.src && !b.alt?.trim()) {
      add("warn", "alt_missing", "The picture has no alternative text (mail apps that block images show nothing).", b.id);
    }
    if (b.href) {
      if (!/^(https:\/\/|mailto:|tel:)/i.test(b.href)) {
        add("block", "bad_link", `Links must be https, mailto or tel (got "${b.href.slice(0, 60)}").`, b.id);
      }
    }
    if (b.type === "button" && !b.text?.trim()) add("warn", "button_empty", "The button has no label.", b.id);
    if ((b.type === "text" || b.type === "mandatory") && /<img\b/i.test(b.html ?? "")) {
      add("warn", "text_image_removed", "Pictures belong in an Image block; one typed into the text will be removed from the email.", b.id);
    }
    if (b.type === "html") {
      if (!(b.html ?? "").replace(/<[^>]+>/g, "").trim() && !/<img\b/i.test(b.html ?? "")) {
        add("warn", "html_empty", "The Custom HTML block is empty.", b.id);
      }
      // Its pictures follow the same rule as every other: published library pictures only.
      for (const p of blockPictures(b.html ?? "")) {
        if (!p.src) {
          add("block", "html_image_pending", p.assetId
            ? `A picture of the pasted HTML (${p.marker}) was copied into the asset library as asset #${p.assetId}: approve it and publish it for email, then choose it for this picture.`
            : `A picture of the pasted HTML (${p.marker}) is not from the asset library yet: choose one for it.`, b.id);
        } else if (!IMAGE_PATH_RE.test(p.src)) {
          add("block", "image_not_cms", `A picture must come from the asset library (got "${p.src.slice(0, 60)}").`, b.id);
        } else if (!p.alt.trim()) {
          add("warn", "alt_missing", `A picture of the pasted HTML (${p.marker}) has no alternative text.`, b.id);
        }
      }
    }
  }

  // No storage (S3) address anywhere a doctor could see one — the rule the whole Approved Email flow enforces.
  const storage = findStorageAddresses(visibleText(design));
  if (storage.length > 0) {
    add("block", "storage_address", `No storage address may reach a doctor: ${describeStorageAddresses(storage)}.`);
  }

  // Merge fields: the names Salesforce fills, {{attachments}}, and the template's declared rep fields.
  const bad = unsupportedTokens(extractTokens([visibleText(design)]), fieldKeys);
  if (bad.length > 0) add("warn", "unknown_tokens", unsupportedTokensMessage(bad));

  return issues;
}

// ---------------------------------------------------------------------------
// Locks: a draft built on a layout version may only change what is not locked.
// ---------------------------------------------------------------------------

/** The properties lock.content and lock.style freeze, per block. */
const CONTENT_FIELDS: (keyof EmailBlock)[] = ["src", "alt", "text", "subtext", "html", "href", "lines", "css"];
const STYLE_FIELDS: (keyof EmailBlock)[] = ["width", "align", "height"];

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Why `draft` is not a legal edit of `base`, lock-wise — or [] when it is. The base is the published layout
 * version the draft was created from; its locks are the law (a draft cannot unlock anything, because the draft's
 * own lock fields are ignored here).
 */
export function validateAgainstBase(base: EmailDesign, draft: EmailDesign): DesignIssue[] {
  const issues: DesignIssue[] = [];
  const add = (key: string, message: string, blockId?: string) =>
    issues.push({ level: "block", key, message, ...(blockId ? { blockId } : {}) });

  const draftBlocks = new Map(allBlocks(draft).map((b) => [b.id, b]));
  const draftOrder = allBlocks(draft).map((b) => b.id);
  const baseBlocks = allBlocks(base);

  let lastIndex = -1;
  for (const b of baseBlocks) {
    const lock = b.lock ?? {};
    const mine = draftBlocks.get(b.id);
    if (!mine) {
      if (lock.remove || b.required) add("locked_removed", `"${b.type}" (${b.id}) is fixed in this layout and cannot be removed.`, b.id);
      continue;
    }
    if (mine.type !== b.type) { add("locked_type", `Block ${b.id} cannot change type.`, b.id); continue; }
    if (lock.content) {
      for (const f of CONTENT_FIELDS) {
        if (!sameValue(mine[f], b[f])) { add("locked_content", `The content of "${b.type}" (${b.id}) is locked.`, b.id); break; }
      }
    }
    if (lock.style) {
      for (const f of STYLE_FIELDS) {
        if (!sameValue(mine[f], b[f])) { add("locked_style", `The look of "${b.type}" (${b.id}) is locked.`, b.id); break; }
      }
    }
    if (lock.move) {
      const idx = draftOrder.indexOf(b.id);
      if (idx < lastIndex) add("locked_moved", `"${b.type}" (${b.id}) cannot be moved.`, b.id);
      lastIndex = Math.max(lastIndex, idx);
    }
  }
  // The colours and font start from the layout and the draft may change them, as in the library builder
  // (a template sent back or rejected is corrected in full). What the layout locks is per block, above.
  return issues;
}

// ---------------------------------------------------------------------------
// Starters: the designs a new layout can begin from. The server owns them so
// every tenant starts from the same, valid skeletons — or from nothing at all.
// ---------------------------------------------------------------------------

export const STARTER_KEYS = ["branded", "followup", "newsletter", "blank"] as const;
export type StarterKey = (typeof STARTER_KEYS)[number];

export const isStarterKey = (v: unknown): v is StarterKey =>
  typeof v === "string" && (STARTER_KEYS as readonly string[]).includes(v);

interface StarterBuilder {
  id: (p: string) => string;
  row: (blocks: EmailBlock[], background?: string) => EmailRow;
  cols: (widths: number[], blocks: EmailBlock[][]) => EmailRow;
}

function makeBuilder(): StarterBuilder {
  let n = 0;
  const id = (p: string) => `${p}-${++n}`;
  return {
    id,
    row: (blocks, background) => ({ id: id("row"), ...(background ? { background } : {}), columns: [{ width: 100, blocks }] }),
    cols: (widths, blocks) => ({ id: id("row"), columns: widths.map((w, i) => ({ width: w, blocks: blocks[i] ?? [] })) }),
  };
}

const MANDATORY_HTML = "<p>Mandatory information: see the current summary of product characteristics.</p>";
const FOOTER_LINES = ["Company name", "Street and number, Postcode City, Country"];

const mandatoryBlock = (id: StarterBuilder["id"]): EmailBlock =>
  ({ id: id("mandatory"), type: "mandatory", html: MANDATORY_HTML });
const footerBlock = (id: StarterBuilder["id"]): EmailBlock =>
  ({ id: id("footer"), type: "footer", lines: [...FOOTER_LINES], src: null, alt: "" });

/**
 * A whole pasted email as a design: the email's own HTML in one Custom HTML block, followed by the place the
 * attached documents appear. Mandatory information and a footer are optional: the pasted email usually has its own,
 * and they can be dragged in like any block.
 */
export function designFromPastedHtml(block: { html: string; css?: string }, settings: Partial<EmailDesignSettings> = {}): EmailDesign {
  const { id, row } = makeBuilder();
  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    settings: { ...DEFAULT_SETTINGS, ...settings },
    rows: [
      row([{ id: id("html"), type: "html", html: block.html, ...(block.css ? { css: block.css } : {}) }]),
      row([{ id: id("attachments"), type: "attachments" }]),
    ],
  };
}

/** The full brand email skeleton (the historical default starter). */
export function starterDesign(settings: Partial<EmailDesignSettings> = {}): EmailDesign {
  const { id, row } = makeBuilder();
  return {
    schemaVersion: DESIGN_SCHEMA_VERSION,
    settings: { ...DEFAULT_SETTINGS, ...settings },
    rows: [
      row([{ id: id("logo"), type: "logo", src: null, alt: "", width: 200, align: "left", lock: { remove: true } }]),
      row([{ id: id("hero"), type: "hero", src: null, alt: "", text: "The claim of this email", subtext: "" }], "primary"),
      row([{ id: id("headline"), type: "headline", text: "Dear {{HCP Name}}," }]),
      row([{ id: id("text"), type: "text", html: "<p>Write the message here.</p>" }]),
      row([{ id: id("attachments"), type: "attachments" }]),
      row([mandatoryBlock(id)]),
      row([footerBlock(id)]),
    ],
  };
}

/** The design a new layout starts from, by starter key. */
export function starterDesignFor(key: StarterKey, settings: Partial<EmailDesignSettings> = {}): EmailDesign {
  if (key === "branded") return starterDesign(settings);
  const { id, row, cols } = makeBuilder();
  const base = { schemaVersion: DESIGN_SCHEMA_VERSION, settings: { ...DEFAULT_SETTINGS, ...settings } };
  switch (key) {
    case "followup":
      // A short personal note after a visit: no hero, the documents up front.
      return { ...base, rows: [
        row([{ id: id("logo"), type: "logo", src: null, alt: "", width: 180, align: "left" }]),
        row([{ id: id("headline"), type: "headline", text: "Dear {{HCP Name}}," }]),
        row([{ id: id("text"), type: "text", html: "<p>Thank you for the conversation. As discussed, the documents are attached below.</p>" }]),
        row([{ id: id("attachments"), type: "attachments" }]),
        row([{ id: id("text2"), type: "text", html: "<p>Kind regards,<br>{{Rep Name}}<br>{{Rep Email}} · {{Rep Phone}}</p>" }]),
        row([mandatoryBlock(id)]),
        row([footerBlock(id)]),
      ] };
    case "newsletter":
      // A richer, picture-led email with a two-column section to build on.
      return { ...base, rows: [
        row([{ id: id("logo"), type: "logo", src: null, alt: "", width: 200, align: "left" }]),
        row([{ id: id("hero"), type: "hero", src: null, alt: "", text: "This month at a glance", subtext: "" }], "primary"),
        row([{ id: id("headline"), type: "headline", text: "Dear {{HCP Name}}," }]),
        row([{ id: id("intro"), type: "text", html: "<p>Write the introduction here.</p>" }]),
        cols([50, 50], [
          [{ id: id("img-l"), type: "image", src: null, alt: "", width: 260, align: "center" },
           { id: id("txt-l"), type: "text", html: "<p><strong>First topic</strong><br>A short teaser.</p>" }],
          [{ id: id("img-r"), type: "image", src: null, alt: "", width: 260, align: "center" },
           { id: id("txt-r"), type: "text", html: "<p><strong>Second topic</strong><br>A short teaser.</p>" }],
        ]),
        row([{ id: id("btn"), type: "button", text: "Read more", href: "https://", align: "center" }]),
        row([{ id: id("div"), type: "divider" }]),
        row([{ id: id("attachments"), type: "attachments" }]),
        row([mandatoryBlock(id)]),
        row([footerBlock(id)]),
      ] };
    case "blank":
      // A truly free canvas. The checks panel reminds the designer that the
      // mandatory information and footer must exist before publishing.
      return { ...base, rows: [] };
  }
}
