/**
 * The email design model, mirrored from the server (backend/src/services/emailDesign/design.ts).
 * The server is the authority: it re-parses and validates every save, so this file only needs the
 * shapes and small helpers the builder UI works with.
 */

export const BLOCK_TYPES = [
  "logo", "hero", "headline", "text", "image", "button", "divider", "spacer", "attachments", "mandatory", "footer",
  // Pasted HTML (plan Phase 5): offered only where the tenant switched it on and the user may paste.
  "html",
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export interface BlockLock {
  content?: boolean;
  style?: boolean;
  move?: boolean;
  remove?: boolean;
}

export interface EmailBlock {
  id: string;
  type: BlockType;
  lock?: BlockLock;
  required?: boolean;
  src?: string | null;
  alt?: string;
  width?: number;
  align?: "left" | "center" | "right";
  href?: string | null;
  text?: string;
  subtext?: string;
  html?: string;
  height?: number;
  lines?: string[];
  /** html: the pasted email's own styles (mobile rules). */
  css?: string;
}

export interface EmailColumn {
  width: number;
  blocks: EmailBlock[];
}

export interface EmailRow {
  id: string;
  background?: string;
  columns: EmailColumn[];
  lock?: BlockLock;
}

export interface EmailDesignSettings {
  primary: string;
  onPrimary: string;
  ink: string;
  background: string;
  /** One of FONT_LABEL's keys (backend: services/emailDesign/fonts.ts). */
  font: EmailFont;
}

export interface EmailDesign {
  schemaVersion: number;
  settings: EmailDesignSettings;
  rows: EmailRow[];
}

export interface DesignIssue {
  level: "block" | "warn";
  key: string;
  message: string;
  blockId?: string;
}

export interface LayoutVersionInfo {
  id: number;
  version: number;
  status: "draft" | "published" | "retired";
  revision: number;
  published_at: string | null;
  /** Why this version was published again. */
  change_note?: string | null;
}

export interface LayoutInfo {
  id: number;
  name: string;
  description: string | null;
  brand_id: number | null;
  language: string | null;
  status: "draft" | "published" | "retired";
}

export interface LayoutDetail {
  layout: LayoutInfo;
  version: LayoutVersionInfo;
  design: EmailDesign;
  issues: DesignIssue[];
}

export interface EmailImage {
  id: number;
  assetId: number;
  fileName: string;
  alt: string;
  brandId: number | null;
  width: number | null;
  height: number | null;
  path: string;
  url: string;
}

export const BLOCK_LABEL: Record<BlockType, string> = {
  logo: "Logo",
  hero: "Hero banner",
  headline: "Headline",
  text: "Text",
  image: "Image",
  button: "Button",
  divider: "Divider",
  spacer: "Spacer",
  attachments: "Attached documents",
  mandatory: "Mandatory information",
  footer: "Footer",
  html: "Custom HTML",
};

export const BLOCK_HINT: Record<BlockType, string> = {
  logo: "The brand logo at the top",
  hero: "Brand colour band with the claim and a picture",
  headline: "The big first line",
  text: "A paragraph of rich text",
  image: "A picture from the asset library",
  button: "A rounded call-to-action",
  divider: "A thin line",
  spacer: "Empty breathing room",
  attachments: "Where the attached documents appear",
  mandatory: "The required legal text",
  footer: "Originator lines and company logo",
  html: "HTML pasted from another tool",
};

let counter = 0;
export const newId = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${(++counter).toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

export function newBlock(type: BlockType): EmailBlock {
  const b: EmailBlock = { id: newId(type), type };
  switch (type) {
    case "logo": return { ...b, src: null, alt: "", width: 200, align: "left" };
    case "hero": return { ...b, src: null, alt: "", text: "The claim of this email", subtext: "" };
    case "headline": return { ...b, text: "A headline" };
    case "text": return { ...b, html: "<p>Write the message here.</p>" };
    case "image": return { ...b, src: null, alt: "", width: 536, align: "center", href: null };
    case "button": return { ...b, text: "Read more", href: "https://", align: "left" };
    case "spacer": return { ...b, height: 16 };
    case "mandatory": return { ...b, html: "<p>Mandatory information.</p>" };
    case "footer": return { ...b, lines: ["Company name", "Street, City"], src: null, alt: "" };
    case "html": return { ...b, html: "" };
    default: return b;
  }
}

export function newRow(widths: number[]): EmailRow {
  return { id: newId("row"), columns: widths.map((w) => ({ width: w, blocks: [] })) };
}

export const cloneDesign = (d: EmailDesign): EmailDesign => JSON.parse(JSON.stringify(d)) as EmailDesign;

/**
 * A pasted email (Custom HTML block) always has a full-width row of its own: a block that shared its column
 * moves to a row above or below it. Each part then keeps its own row toolbar, so deleting the footer's row can
 * never take the pasted email with it. Changes the design in place; returns whether anything moved.
 */
export function separateHtmlRows(d: EmailDesign): boolean {
  let moved = false;
  const rows: EmailRow[] = [];
  for (const row of d.rows) {
    const blocks = row.columns.length === 1 ? row.columns[0].blocks : [];
    if (blocks.length < 2 || !blocks.some((b) => b.type === "html")) { rows.push(row); continue; }
    moved = true;
    let first = true;
    let run: EmailBlock[] = [];
    const flush = (part: EmailBlock[]) => {
      if (part.length === 0) return;
      rows.push(first
        ? { ...row, columns: [{ ...row.columns[0], blocks: part }] }
        : { ...newRow([100]), ...(row.background ? { background: row.background } : {}), columns: [{ width: 100, blocks: part }] });
      first = false;
    };
    for (const b of blocks) {
      if (b.type === "html") { flush(run); run = []; flush([b]); } else run.push(b);
    }
    flush(run);
  }
  if (moved) d.rows = rows;
  return moved;
}

export const allBlocks = (d: EmailDesign): EmailBlock[] => d.rows.flatMap((r) => r.columns.flatMap((c) => c.blocks));

/** Where a block sits: [rowIndex, columnIndex, blockIndex], or null. */
export function findBlock(d: EmailDesign, blockId: string): [number, number, number] | null {
  for (let r = 0; r < d.rows.length; r++) {
    const row = d.rows[r];
    for (let c = 0; c < row.columns.length; c++) {
      const i = row.columns[c].blocks.findIndex((b) => b.id === blockId);
      if (i >= 0) return [r, c, i];
    }
  }
  return null;
}

/** The email-safe fonts, as backend/src/services/emailDesign/fonts.ts defines them (keep the two in step). */
const EMAIL_FONTS = {
  gothic: { label: "Century Gothic", stack: "'Century Gothic',Gotham,Arial,Helvetica,sans-serif", group: "Sans serif" },
  arial: { label: "Arial", stack: "Arial,Helvetica,sans-serif", group: "Sans serif" },
  helvetica: { label: "Helvetica", stack: "'Helvetica Neue',Helvetica,Arial,sans-serif", group: "Sans serif" },
  verdana: { label: "Verdana", stack: "Verdana,Geneva,sans-serif", group: "Sans serif" },
  tahoma: { label: "Tahoma", stack: "Tahoma,Geneva,Verdana,sans-serif", group: "Sans serif" },
  trebuchet: { label: "Trebuchet MS", stack: "'Trebuchet MS','Lucida Grande',Arial,sans-serif", group: "Sans serif" },
  segoe: { label: "Segoe UI", stack: "'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif", group: "Sans serif" },
  calibri: { label: "Calibri", stack: "Calibri,Carlito,Arial,sans-serif", group: "Sans serif" },
  lucida: { label: "Lucida Sans", stack: "'Lucida Sans Unicode','Lucida Grande',Arial,sans-serif", group: "Sans serif" },
  georgia: { label: "Georgia", stack: "Georgia,'Times New Roman',serif", group: "Serif" },
  times: { label: "Times New Roman", stack: "'Times New Roman',Times,serif", group: "Serif" },
  palatino: { label: "Palatino", stack: "'Palatino Linotype','Book Antiqua',Palatino,serif", group: "Serif" },
  garamond: { label: "Garamond", stack: "Garamond,'EB Garamond',Georgia,serif", group: "Serif" },
  courier: { label: "Courier New", stack: "'Courier New',Courier,monospace", group: "Monospace" },
} as const;

export type EmailFont = keyof typeof EMAIL_FONTS;
export const FONT_KEYS = Object.keys(EMAIL_FONTS) as EmailFont[];
export const FONT_GROUPS = ["Sans serif", "Serif", "Monospace"] as const;
export const FONT_GROUP = Object.fromEntries(FONT_KEYS.map((k) => [k, EMAIL_FONTS[k].group])) as Record<EmailFont, (typeof FONT_GROUPS)[number]>;
export const FONT_LABEL = Object.fromEntries(FONT_KEYS.map((k) => [k, EMAIL_FONTS[k].label])) as Record<EmailFont, string>;
export const FONT_STACK = Object.fromEntries(FONT_KEYS.map((k) => [k, EMAIL_FONTS[k].stack])) as Record<EmailFont, string>;

/** The merge fields Salesforce fills, for the token picker (crmTemplateTokens.ts). */
export const MERGE_TOKENS = [
  "HCP Name", "HCP Specialty", "HCO Name", "Rep Name", "Rep Email", "Rep Phone",
  "Territory", "Product Name", "Brand Name", "Call Date", "Meeting Date", "Next Visit Date",
] as const;

/** One entry of the text toolbar's insert menu. */
export interface InsertToken {
  token: string;
  label: string;
  /** "Salesforce fills" | "Rep fields" — the menu groups by it. */
  group: string;
  hint?: string;
}

export const SALESFORCE_INSERT_TOKENS: InsertToken[] = MERGE_TOKENS.map((t) => ({
  token: t,
  label: t,
  group: "Salesforce fills",
}));

/** The same fields under a neutral name, for a tenant without Approved Email. */
export const MERGE_FIELD_TOKENS: InsertToken[] = SALESFORCE_INSERT_TOKENS.map((t) => ({ ...t, group: "Merge fields" }));

/** Font sizes the server-side sanitiser lets through on a span (crmEmailThemes.FONT_SIZES subset). */
export const INLINE_FONT_SIZES = [12, 14, 16, 18, 20, 24] as const;
