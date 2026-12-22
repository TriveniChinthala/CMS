/**
 * Brand themes for Approved Email: the look of the email a doctor receives, taken from the customer's design
 * guidelines (Allergopharma and its product brands).
 *
 * The author writes the content (headline, body, mandatory information) and the theme wraps it: header, claim bar,
 * footer, colours and type are the theme's, so they cannot be changed from the body. The same output is used for the
 * live preview and for the `bodyHtml` published to Salesforce, so what the author sees is what is sent.
 *
 * Email clients are unforgiving, so the markup is table based with inline styles, 600 px wide, no scripts, no external
 * CSS and no SVG. The guidelines name Gotham for print and Century Gothic for electronic media; Gotham is licensed and
 * not available in email, so the stack starts with Century Gothic.
 *
 * Merge tokens ({{HCP Name}} ...) are left exactly as written: Salesforce fills them in when the email is sent.
 * Every document is a link that shows its label; the address is only the link target.
 */

export interface CrmTheme {
  id: string;
  name: string;
  /** Brand names (lowercase) that select this theme automatically. */
  brandMatchers: string[];
  /**
   * The tenants that have this theme: a tenant whose slug or name, lowercased and stripped of everything but letters
   * and digits, starts with one of these. Any other tenant does not see it (it has the plain email).
   */
  tenantPrefixes: string[];
  /** The claim bar, buttons, table headers and rules. */
  primary: string;
  /** Headlines and links on white. The brand colour itself when it is readable there. */
  ink: string;
  /** Text and icons on the primary colour. */
  onPrimary: string;
  /** The brand's light background colour, used for boxes and the page tint. */
  background: string;
  /** Secondary colours for rules, table rows and highlights. */
  accents: string[];
  /** The name set in the header when the logo image cannot be shown. */
  wordmark: string;
  /**
   * The logo files in assets/brand, taken from the design guidelines. The first whose `whenBrand` pattern matches the
   * template's brand is used; the last entry has no pattern and is the default.
   */
  logos: Array<{ file: string; whenBrand?: string }>;
  /** The key visual shown beside the claim (a file in assets/brand), or null. */
  hero: string | null;
  claim: string | null;
  strapline: string | null;
}

const BODY_TEXT = "#1d1d1b";
const MUTED_TEXT = "#5b5b59";
// No quotes around the family names (valid CSS for names made of plain words): the email's attributes are written with
// single quotes (see wireSafeHtml), so a quote inside a style value would end the attribute.
const FONT = "Century Gothic,Gotham,Arial,Helvetica,sans-serif";

// P0-6: the footer address is never written in code. It is the template's own footer, or the product's company
// address from Required content (services/crmEmailRequiredContent.ts), filled in at submit.

/** Allergopharma's own tenant: slugs such as allergopharma, allergopharam, allergo, allergo_pharma, allergo-pharam. */
const ALLERGOPHARMA_TENANTS = ["allergopharma", "allergopharam", "allergo"];

export const MAX_FOOTER_LINES = 4;
export const MAX_FOOTER_LINE_LENGTH = 200;

/** The footer the designer wrote: plain text lines, at most four of 200 characters, no markup. */
export function validateFooter(raw: unknown): { text: string | null; error?: string } {
  if (raw === undefined || raw === null) return { text: null };
  if (typeof raw !== "string") return { text: null, error: "The footer must be text." };
  const lines = raw.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { text: null };
  if (lines.length > MAX_FOOTER_LINES) return { text: null, error: `The footer can have at most ${MAX_FOOTER_LINES} lines.` };
  if (lines.some((l) => l.length > MAX_FOOTER_LINE_LENGTH)) return { text: null, error: `Each footer line can have at most ${MAX_FOOTER_LINE_LENGTH} characters.` };
  if (lines.some((l) => /[<>]/.test(l))) return { text: null, error: "The footer is plain text: remove < and >." };
  return { text: lines.join("\n") };
}

/** The stored footer as lines for the renderer; undefined (no address) when there is none. */
export const footerLinesOf = (stored: string | null | undefined): string[] | undefined => {
  const lines = (stored ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 ? lines : undefined;
};

export const CRM_THEMES: CrmTheme[] = [
  {
    id: "allergovit",
    name: "ALLERGOVIT",
    brandMatchers: ["allergovit"],
    tenantPrefixes: ALLERGOPHARMA_TENANTS,
    primary: "#004f9f",
    ink: "#004f9f",
    onPrimary: "#ffffff",
    background: "#a7cd7d",
    accents: ["#28b6be", "#3fa535", "#eb5e53"],
    wordmark: "ALLERGOVIT®",
    logos: [{ file: "logo-allergovit.png" }],
    hero: "hero-allergovit.jpg",
    claim: "Back to a full life",
    strapline: "Allergen immunotherapy for pollen allergy",
  },
  {
    id: "acaroid",
    name: "ACAROID",
    brandMatchers: ["acaroid"],
    tenantPrefixes: ALLERGOPHARMA_TENANTS,
    primary: "#f9b22d",
    // The guide sets headlines in the brand orange; on white that is about 1.9:1, so headlines and links use a darker orange.
    ink: "#a86100",
    // The guide sets white on the orange bar. White on #f9b22d is far below readable contrast, so the text is dark.
    onPrimary: BODY_TEXT,
    background: "#ffed00",
    accents: ["#00a384", "#eb5e53", "#3fa535", "#28b6be"],
    wordmark: "ACAROID®",
    logos: [{ file: "logo-acaroid.png" }],
    hero: "hero-acaroid.jpg",
    claim: "Back to full energy",
    strapline: "Allergen immunotherapy for house dust mite allergy",
  },
  {
    id: "novo-helisen",
    name: "NOVO-HELISEN",
    brandMatchers: ["novo-helisen", "novo helisen", "novohelisen"],
    tenantPrefixes: ALLERGOPHARMA_TENANTS,
    primary: "#d70057",
    ink: "#d70057",
    onPrimary: "#ffffff",
    background: "#fbe3ec",
    accents: ["#f9a75e", "#a7cd7d", "#3fa535", "#009fe3"],
    wordmark: "NOVO-HELISEN®",
    logos: [{ file: "logo-novo-helisen-depot.png", whenBrand: "depot" }, { file: "logo-novo-helisen.png" }],
    hero: "hero-novo-helisen.jpg",
    claim: "Back to full energy",
    strapline: null,
  },
  {
    id: "diagnostics",
    name: "DIAGNOSTICS",
    brandMatchers: ["diagnostics", "provocation", "skin prick"],
    tenantPrefixes: ALLERGOPHARMA_TENANTS,
    primary: "#003b54",
    ink: "#003b54",
    onPrimary: "#ffffff",
    background: "#28999a",
    accents: ["#669a31", "#e58a4b", "#eb5e53"],
    wordmark: "DIAGNOSTICS",
    logos: [{ file: "logo-diagnostics.png" }],
    hero: null,
    claim: null,
    strapline: null,
  },
  {
    id: "allergopharma",
    name: "Allergopharma",
    brandMatchers: ["allergopharma"],
    tenantPrefixes: ALLERGOPHARMA_TENANTS,
    primary: "#283583",
    ink: "#283583",
    onPrimary: "#ffffff",
    background: "#e5f5fc",
    accents: ["#009fe3", "#cb6615", "#3fa535", "#646363"],
    wordmark: "allergopharma",
    logos: [{ file: "logo-allergopharma.png" }],
    hero: null,
    claim: "Allergies in best hands",
    strapline: null,
  },
];

export const isThemeId = (id: unknown): id is string => typeof id === "string" && CRM_THEMES.some((t) => t.id === id);
export const getTheme = (id: string | null | undefined): CrmTheme | null => CRM_THEMES.find((t) => t.id === id) ?? null;

/** The brand themes a tenant has, decided by its slug and name. Most tenants have none: they use the plain email. */
export function themesForTenant(tenant: { slug?: string | null; name?: string | null }): CrmTheme[] {
  const keys = [tenant.slug, tenant.name].map((v) => (v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);
  return CRM_THEMES.filter((t) => t.tenantPrefixes.some((p) => keys.some((k) => k.startsWith(p))));
}

/** The theme for a brand name, when the brand has one (the most specific product wins over the company). */
export function themeForBrand(brand: string | null | undefined, themes: CrmTheme[] = CRM_THEMES): CrmTheme | null {
  const b = (brand ?? "").trim().toLowerCase();
  if (!b) return null;
  return themes.find((t) => t.brandMatchers.some((m) => b.includes(m))) ?? null;
}

/** The Allergopharma company logo: in the footer of every product theme, as the guidelines place it. */
export const COMPANY_LOGO = "logo-allergopharma.png";

/** The logo file for a theme and the template's brand (NOVO-HELISEN Depot has its own). */
export function logoFileFor(theme: CrmTheme, brand?: string | null): string {
  const b = (brand ?? "").toLowerCase();
  const hit = theme.logos.find((l) => !l.whenBrand || new RegExp(l.whenBrand, "i").test(b));
  return (hit ?? theme.logos[theme.logos.length - 1]).file;
}

/** Every image file the themes use, so a missing one is caught by a test, not by a doctor. */
export const brandAssetFiles = (): string[] => [...new Set([COMPANY_LOGO, ...CRM_THEMES.flatMap((t) => [...t.logos.map((l) => l.file), ...(t.hero ? [t.hero] : [])])])];

/** The image files one email of this theme shows: the logo, the key visual and the company logo (not twice on its own theme). */
export function themeAssetFiles(theme: CrmTheme, brand?: string | null): string[] {
  return [logoFileFor(theme, brand), ...(theme.hero ? [theme.hero] : []), ...(theme.id === "allergopharma" ? [] : [COMPANY_LOGO])];
}

const assetUrl = (base: string, file: string) => `${base.replace(/\/+$/, "")}/api/public-brand/${file}`;

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

/** A colour mixed with white: 100 is the colour itself, 30 is a light tint of it. */
export function tint(hex: string, percent: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const mix = (c: number) => Math.round(255 - (255 - c) * (percent / 100));
  const to = (c: number) => mix(c).toString(16).padStart(2, "0");
  return `#${to((n >> 16) & 255)}${to((n >> 8) & 255)}${to(n & 255)}`;
}

/**
 * The colours the designer can apply to text: the brand's own, plus black, grey and white. `text` colours the letters,
 * `highlight` marks them with a light background.
 */
export function themePalette(theme: CrmTheme | null): { text: string[]; highlight: string[] } {
  if (!theme) {
    return { text: [BODY_TEXT, MUTED_TEXT, "#b91c1c", "#15803d", "#1d4ed8", "#b45309"], highlight: ["#fff3a3", "#dcfce7", "#dbeafe", "#fee2e2"] };
  }
  const unique = (xs: string[]) => [...new Set(xs.map((x) => x.toLowerCase()))];
  return {
    text: unique([theme.ink, theme.primary, ...theme.accents, BODY_TEXT, MUTED_TEXT, "#000000", "#ffffff"]),
    highlight: unique([tint(theme.background, 35), tint(theme.primary, 20), tint(theme.accents[0] ?? theme.primary, 25), "#fff3a3", "#ffffff"]),
  };
}
export const paletteColors = (theme: CrmTheme | null): string[] => {
  const p = themePalette(theme);
  return [...p.text, ...p.highlight];
};

// ---------------------------------------------------------------------------
// Sanitising the author's HTML
// ---------------------------------------------------------------------------

const ALLOWED_TAGS = new Set([
  "p", "br", "h1", "h2", "h3", "h4", "ul", "ol", "li", "strong", "b", "em", "i", "u", "a", "span", "div", "hr",
  "table", "thead", "tbody", "tr", "th", "td", "sup", "sub", "img", "s",
]);
const VOID_TAGS = new Set(["br", "hr", "img"]);
/** Blocks the theme draws (see styleBlocks). */
export const THEME_BLOCKS = ["highlight", "argument", "info", "mandatory"] as const;
export type ThemeBlock = (typeof THEME_BLOCKS)[number];

/** Sizes the designer may set, in pixels. Headings and body text have their own size; these are for emphasis. */
export const FONT_SIZES = [12, 13, 14, 16, 18, 20, 24, 28, 32] as const;

const STYLE_PROPS: Record<string, RegExp> = {
  "text-align": /^(left|center|right|justify)$/i,
  "font-weight": /^(normal|bold|[1-9]00)$/i,
  "font-style": /^(normal|italic)$/i,
  "text-decoration": /^(none|underline|line-through)$/i,
  "font-size": new RegExp(`^(${FONT_SIZES.join("|")})px$`, "i"),
};

const escAttr = (v: string) => v.replace(/&(?!(?:[a-z]+|#\d+|#x[0-9a-f]+);)/gi, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escapeText = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function safeHref(raw: string): string | null {
  const v = raw.trim();
  return /^(https:\/\/|mailto:|tel:)/i.test(v) && !/[\s<>"]/.test(v.replace(/&amp;/g, "&")) ? v : null;
}

function filterStyle(raw: string, palette: ReadonlySet<string>): string {
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const value = part.slice(i + 1).trim().toLowerCase();
    if (STYLE_PROPS[prop]?.test(value)) out.push(`${prop}:${value}`);
    // A colour only from the brand's palette: the look stays the brand's, the designer chooses within it.
    else if ((prop === "color" || prop === "background-color") && palette.has(value)) out.push(`${prop}:${value}`);
  }
  return out.join(";");
}

/**
 * Keep only what the theme understands: an allow-list of tags and attributes, no scripts or event handlers, https
 * addresses only, and a style attribute reduced to alignment, emphasis, a few sizes and colours from the palette
 * (fonts and every other colour belong to the theme).
 * Unknown tags are dropped but their text stays. Unbalanced tags are closed.
 */
export function sanitizeEmailHtml(html: string, palette: readonly string[] = []): string {
  const allowedColors = new Set(palette.map((c) => c.toLowerCase()));
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|embed|form|svg|math|head|title|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(script|style|iframe|object|embed|form|svg|math|head|title|noscript|template)\b[^>]*>/gi, "");
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  const text = (s: string) => s.replace(/</g, "&lt;");

  let out = "";
  let last = 0;
  const stack: string[] = [];
  let inBlock = false;
  let skippedDivs = 0;

  for (const m of cleaned.matchAll(tagRe)) {
    out += text(cleaned.slice(last, m.index));
    last = m.index! + m[0].length;
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) continue;

    if (closing) {
      if (VOID_TAGS.has(tag)) continue;
      if (tag === "div" && skippedDivs > 0) { skippedDivs--; continue; }
      const at = stack.lastIndexOf(tag);
      if (at < 0) continue;
      while (stack.length > at) {
        const t = stack.pop()!;
        if (t === "div") inBlock = false;
        out += `</${t}>`;
      }
      continue;
    }

    const attrs: Record<string, string> = {};
    for (const a of m[3].matchAll(attrRe)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";

    if (tag === "div" && inBlock) { skippedDivs++; continue; }

    const parts: string[] = [];
    const style = attrs.style ? filterStyle(attrs.style, allowedColors) : "";
    if (style) parts.push(`style="${style}"`);
    if (tag === "a") {
      const href = attrs.href ? safeHref(attrs.href) : null;
      if (href) parts.push(`href="${escAttr(href)}"`);
    } else if (tag === "img") {
      const src = attrs.src ? safeHref(attrs.src) : null;
      if (!src || !/^https:/i.test(src)) continue;
      parts.push(`src="${escAttr(src)}"`, `alt="${escAttr(attrs.alt ?? "")}"`);
      for (const k of ["width", "height"] as const) if (/^\d{1,4}$/.test(attrs[k] ?? "")) parts.push(`${k}="${attrs[k]}"`);
    } else if (tag === "td" || tag === "th") {
      for (const k of ["colspan", "rowspan"] as const) if (/^\d{1,2}$/.test(attrs[k] ?? "")) parts.push(`${k}="${attrs[k]}"`);
    } else if (tag === "div") {
      const block = (attrs["data-cms-block"] ?? "").toLowerCase();
      if ((THEME_BLOCKS as readonly string[]).includes(block)) {
        parts.push(`data-cms-block="${block}"`);
        if (attrs["data-title"]) parts.push(`data-title="${escAttr(attrs["data-title"].slice(0, 120))}"`);
        inBlock = true;
      }
    }
    out += `<${tag}${parts.length ? " " + parts.join(" ") : ""}>`;
    if (!VOID_TAGS.has(tag)) stack.push(tag);
  }
  out += text(cleaned.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}

// ---------------------------------------------------------------------------
// Styling
// ---------------------------------------------------------------------------

interface Ctx { theme: CrmTheme }

const BASE = `font-family:${FONT};color:${BODY_TEXT};`;

const MANDATORY_RE = /<div data-cms-block="mandatory"(?: data-title="[^"]*")?>([\s\S]*?)<\/div>/g;

/** The mandatory text is small print: same family, smaller and muted. */
function mandatoryStyles(): Record<string, string> {
  const small = `font-family:${FONT};font-size:12px;line-height:1.5;color:${MUTED_TEXT};`;
  return { p: `${small}margin:0 0 8px;`, ul: `${small}margin:0 0 8px;padding-left:20px;`, ol: `${small}margin:0 0 8px;padding-left:20px;`, li: `${small}margin:0 0 4px;`, a: `color:${MUTED_TEXT};text-decoration:underline;`, h1: `${small}font-weight:700;margin:0 0 6px;`, h2: `${small}font-weight:700;margin:0 0 6px;`, h3: `${small}font-weight:700;margin:0 0 6px;`, h4: `${small}font-weight:700;margin:0 0 6px;` };
}

function tagStyles(theme: CrmTheme): Record<string, string> {
  const rule = tint(theme.primary, 30);
  return {
    h1: `${BASE}color:${theme.ink};font-size:26px;line-height:1.25;font-weight:700;margin:0 0 14px;`,
    h2: `${BASE}color:${theme.ink};font-size:21px;line-height:1.3;font-weight:700;margin:22px 0 10px;`,
    h3: `${BASE}color:${theme.ink};font-size:18px;line-height:1.3;font-weight:700;margin:18px 0 8px;`,
    h4: `${BASE}color:${theme.ink};font-size:16px;line-height:1.3;font-weight:700;margin:16px 0 6px;`,
    p: `${BASE}font-size:15px;line-height:1.6;margin:0 0 14px;`,
    ul: `${BASE}font-size:15px;line-height:1.6;margin:0 0 14px;padding-left:22px;`,
    ol: `${BASE}font-size:15px;line-height:1.6;margin:0 0 14px;padding-left:22px;`,
    li: `${BASE}margin:0 0 6px;`,
    a: `color:${theme.ink};text-decoration:underline;font-weight:700;`,
    hr: `border:0;border-top:1px solid ${rule};margin:20px 0;`,
    table: `${BASE}border-collapse:collapse;width:100%;margin:0 0 16px;font-size:14px;`,
    th: `background:${theme.primary};color:${theme.onPrimary};text-align:left;padding:9px 12px;font-weight:700;border-bottom:3px solid #ffffff;`,
    td: `padding:9px 12px;border-bottom:1px solid ${rule};vertical-align:top;`,
    sup: "font-size:11px;line-height:0;",
    sub: "font-size:11px;line-height:0;",
  };
}

/** Add the theme's style to each tag, in front of the few alignment/emphasis properties the author may set. */
function styleTags(html: string, styles: Record<string, string>): string {
  return html.replace(/<([a-z0-9]+)((?: [^>]*?)?)(\/?)>/g, (whole, tag: string, attrs: string) => {
    const base = styles[tag];
    if (!base) return whole;
    const own = /\sstyle="([^"]*)"/.exec(attrs);
    const merged = base + (own ? own[1] : "");
    const rest = attrs.replace(/\sstyle="[^"]*"/, "");
    return `<${tag} style="${merged}"${rest}>`;
  });
}

/** Draw the blocks the theme owns (the mandatory text is taken out before, see renderThemedEmail). */
function styleBlocks(html: string, ctx: Ctx): string {
  const { theme } = ctx;
  const row = (inner: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;border-collapse:collapse"><tr>${inner}</tr></table>`;
  return html.replace(
    /<div data-cms-block="(highlight|argument|info)"((?: data-title="[^"]*")?)>([\s\S]*?)<\/div>/g,
    (_w, block: ThemeBlock, titleAttr: string, inner: string) => {
      const title = /data-title="([^"]*)"/.exec(titleAttr)?.[1] ?? "";
      if (block === "highlight") {
        return row(`<td width="4" style="width:4px;background:${theme.primary};font-size:0;line-height:0">&nbsp;</td><td style="padding:2px 0 2px 14px;${BASE}font-size:16px;line-height:1.55;font-weight:700">${inner}</td>`);
      }
      if (block === "argument") {
        const mark = `<td width="44" valign="top" style="width:44px;padding:14px 0 14px 16px;color:${theme.onPrimary};font-size:20px;font-weight:700;font-family:Arial,sans-serif">&#10003;</td>`;
        const text = `<td style="padding:12px 16px 12px 4px;${BASE}color:${theme.onPrimary};font-size:15px;line-height:1.45">${title ? `<div style="font-size:16px;font-weight:700;margin:0 0 2px;color:${theme.onPrimary}">${title}</div>` : ""}${inner}</td>`;
        return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;border-collapse:separate;background:${theme.primary};border-radius:10px"><tr>${mark}${text}</tr></table>`;
      }
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;border-collapse:separate;background:${tint(theme.background, 35)};border-radius:10px"><tr><td style="padding:14px 18px;${BASE}font-size:14px;line-height:1.55">${title ? `<div style="font-size:15px;font-weight:700;color:${theme.ink};margin:0 0 6px">${title}</div>` : ""}${inner}</td></tr></table>`;
    },
  );
}

/**
 * The body as plain-text source: a block's title (kept in an attribute so the theme can style it) becomes a line of its
 * own, so the plain text the iPad shows reads like the email does.
 */
export function blocksToPlainHtml(html: string): string {
  return sanitizeEmailHtml(html).replace(
    /<div data-cms-block="(?:argument|info)" data-title="([^"]*)">([\s\S]*?)<\/div>/g,
    (_w, title: string, inner: string) => `<p>${title}</p>${inner}`,
  ).replace(/<div data-cms-block="[a-z]+"(?: data-title="[^"]*")?>/g, "<div>");
}

/** The documents as buttons that show their label; the address is only the link target. */
export function renderDocumentButtons(theme: CrmTheme, links: Array<{ label: string; url: string }>): string {
  const rows = links
    .map(
      (l) =>
        `<tr><td style="padding:0 0 10px"><a href="${escAttr(l.url)}" style="display:inline-block;background:${theme.primary};color:${theme.onPrimary};font-family:${FONT};font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;padding:13px 24px;border-radius:26px">${escapeText(l.label)}</a></td></tr>`,
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 16px">${rows}</table>`;
}

/** Sample values for the preview; the sent email carries the tokens for Salesforce to fill. */
const SAMPLE_VALUES: Record<string, string> = {
  "hcp name": "Dr. Recipient", "hcp specialty": "Allergology", "hco name": "City Clinic", "rep name": "Alex Representative",
  "rep email": "alex.rep@example.com", "rep phone": "+49 40 000000", territory: "North", "product name": "Product",
  "brand name": "Brand", "call date": "1 Jan 2027", "meeting date": "1 Jan 2027", "next visit date": "1 Feb 2027",
  hcp: "Dr. Recipient", rep: "Alex Representative",
};
/**
 * Put ready-made HTML where a rep field's {{key}} sits (the preview draws a picklist as a dropdown and a text field as a
 * box). The snippets are built by the CMS from escaped values; a token that is not in `byKey` is left as it is.
 */
export function fillSampleHtml(html: string, byKey: Record<string, string> | null | undefined): string {
  if (!byKey) return html;
  return html.replace(/\{\{\s*([A-Za-z0-9_ ]+?)\s*\}\}/g, (w, name: string) => byKey[name] ?? w);
}

/** `extra` holds sample values for the template's own rep fields (key -> text); they win over the built-in ones. `escape` is off for plain text such as a subject. */
export function fillSampleTokens(html: string, extra?: Record<string, string> | null, escape = true): string {
  return html.replace(/\{\{\s*([A-Za-z0-9_ ]+?)\s*\}\}/g, (w, name: string) => {
    const v = extra?.[name] ?? SAMPLE_VALUES[name.toLowerCase()];
    return v === undefined ? w : escape ? escapeText(v) : v;
  });
}

// ---------------------------------------------------------------------------
// The email
// ---------------------------------------------------------------------------

export interface ThemedEmailInput {
  theme: CrmTheme;
  subject: string;
  headline?: string | null;
  preheader?: string | null;
  /** The template's brand: some brands have their own logo (NOVO-HELISEN Depot). */
  brand?: string | null;
  /** The author's body HTML, with merge tokens. */
  bodyHtml: string;
  /** Where {{attachments}} sits, the documents appear as buttons with these labels. Without them the token stays. */
  documents?: Array<{ label: string; url: string }> | null;
  /** The public address of this CMS: the logos and the key visual are loaded from it. Without it the name is text. */
  assetBaseUrl?: string | null;
  /** The final address of an image file (the tenant's S3), by file name. A file listed here is loaded from there; the rest from the CMS address. */
  assetUrls?: Record<string, string> | null;
  /** Show sample values instead of the tokens (the preview). */
  sample?: boolean;
  /** With `sample`: a sample value for each rep field the template defines (a picklist shows an option), by field key. */
  sampleValues?: Record<string, string> | null;
  /** With `sample`: HTML for a field in the body (a dropdown, a text box), by field key. Only the body takes it; the subject, headline and title keep the text sample. */
  sampleHtml?: Record<string, string> | null;
  footerLines?: string[];
}

const ATTACHMENTS_RE = /\{\{\s*attachments\s*\}\}/gi;

/**
 * The email goes to Salesforce as a JSON string, where every double quote is written \" and every line break \n. A
 * receiver that keeps that raw text (or serialises the value a second time) stores HTML whose attributes read
 * src=\"https://...\": the browser then finds no image and no style, and shows the backslashes. So the HTML is written
 * without the characters JSON escapes: attributes in single quotes, a quote in text as &quot;, a backslash as &#92;,
 * and no line breaks. It renders identically, and survives such a receiver.
 */
export function wireSafeHtml(html: string): string {
  return html
    .replace(/>\s*[\r\n]+\s*</g, "><")
    .replace(/\s*[\r\n]+\s*/g, " ")
    .split(/(<[^>]*>)/)
    .map((part, i) =>
      i % 2 === 1
        ? part.replace(/="([^"]*)"/g, (_w, v: string) => `='${v.replace(/\\/g, "&#92;").replace(/'/g, "&#39;")}'`)
        : part.replace(/"/g, "&quot;").replace(/\\/g, "&#92;"),
    )
    .join("");
}

export function renderThemedEmail(input: ThemedEmailInput): string {
  return wireSafeHtml(renderThemedEmailRaw(input));
}

function renderThemedEmailRaw(input: ThemedEmailInput): string {
  const { theme } = input;
  const ctx: Ctx = { theme };
  const mandatoryParts: string[] = [];
  const withoutMandatory = sanitizeEmailHtml(input.bodyHtml, paletteColors(theme)).replace(MANDATORY_RE, (_w, inner: string) => {
    mandatoryParts.push(inner);
    return "";
  });
  let body = styleBlocks(styleTags(withoutMandatory, tagStyles(theme)), ctx);
  let mandatoryHtml = styleTags(mandatoryParts.join(""), mandatoryStyles());
  if (input.documents && input.documents.length > 0) {
    const buttons = renderDocumentButtons(theme, input.documents);
    // The element sits in its own <div> or <p>; a table cannot live inside a <p>, so the wrapper is replaced as well.
    body = body
      .replace(/<(p|div)\b[^>]*>\s*\{\{\s*attachments\s*\}\}\s*<\/\1>/gi, () => buttons)
      .replace(ATTACHMENTS_RE, () => buttons);
  }
  const fill = (s: string) => (input.sample ? fillSampleTokens(s, input.sampleValues) : s);
  const fillHtml = (s: string) => (input.sample ? fillSampleHtml(s, input.sampleHtml) : s);
  body = fill(fillHtml(body));
  mandatoryHtml = fill(fillHtml(mandatoryHtml));

  const base = input.assetBaseUrl?.trim() || null;
  const headline = input.headline?.trim() ? fill(escapeText(input.headline.trim())) : "";
  const preheader = input.preheader?.trim() ? fill(escapeText(input.preheader.trim())) : "";
  const footerText = (input.footerLines ?? []).map((l) => escapeText(l)).join("<br>");
  const pad = "padding-left:32px;padding-right:32px;";
  const urlOf = (file: string): string | null => input.assetUrls?.[file] ?? (base ? assetUrl(base, file) : null);
  const img = (file: string, alt: string, extra: string) => `<img src="${escAttr(urlOf(file)!)}" alt="${escAttr(alt)}" border="0" style="display:block;border:0;outline:none;text-decoration:none;${extra}">`;

  // The header: the product logo on white (the guidelines allow it on white or the brand's flat background only).
  const logo = urlOf(logoFileFor(theme, input.brand))
    ? img(logoFileFor(theme, input.brand), theme.name, "width:230px;max-width:100%;height:auto")
    : `<span style="font-family:${FONT};font-size:24px;font-weight:700;letter-spacing:0.5px;color:#000000">${escapeText(theme.wordmark)}</span><div style="height:4px;width:64px;background:${theme.primary};border-radius:4px;margin-top:6px;font-size:0;line-height:0">&nbsp;</div>`;

  // The hero: the brand colour with the claim, and the key visual beside it. Without a picture, just the claim bar.
  const claimText = theme.claim
    ? `<div style="font-family:${FONT};font-size:${theme.hero && urlOf(theme.hero) ? 28 : 19}px;font-weight:700;line-height:1.2;color:${theme.onPrimary}">${escapeText(theme.claim)}</div>${theme.strapline ? `<div style="font-family:${FONT};font-size:${theme.hero && urlOf(theme.hero) ? 14 : 12}px;font-weight:400;line-height:1.4;margin-top:${theme.hero && urlOf(theme.hero) ? 10 : 2}px;color:${theme.onPrimary}">${escapeText(theme.strapline)}</div>` : ""}`
    : "";
  let hero: string;
  if (theme.hero && urlOf(theme.hero)) {
    hero =
      `<tr><td style="background:${theme.primary};padding:0">` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
      `<td class="cms-stack cms-pad" valign="middle" style="${pad}padding-top:24px;padding-bottom:24px">${claimText}</td>` +
      `<td class="cms-stack cms-hero" width="170" valign="middle" align="center" style="width:170px;padding:20px 28px 20px 0">` +
      img(theme.hero, "", "width:120px;max-width:100%;height:auto;border-radius:14px;border:3px solid #ffffff") +
      `</td></tr></table></td></tr>`;
  } else if (theme.claim) {
    hero = `<tr><td class="cms-pad" style="${pad}padding-top:14px;padding-bottom:14px;background:${theme.primary}">${claimText}</td></tr>`;
  } else {
    hero = `<tr><td style="height:8px;font-size:0;line-height:0;background:${theme.primary}">&nbsp;</td></tr>`;
  }

  // The footer: a double bar (the guidelines' double curve), the originator's address at the left and the
  // Allergopharma company logo at the right.
  const companyLogo = urlOf(COMPANY_LOGO) && theme.id !== "allergopharma" ? img(COMPANY_LOGO, "Allergopharma", "width:120px;max-width:100%;height:auto") : "";
  const footer =
    `<tr><td style="height:4px;font-size:0;line-height:0;background:${tint(theme.primary, 30)}">&nbsp;</td></tr>` +
    `<tr><td style="height:8px;font-size:0;line-height:0;background:${theme.primary}">&nbsp;</td></tr>` +
    `<tr><td style="background:#ffffff;border-radius:0 0 12px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td class="cms-stack cms-pad" valign="middle" style="${pad}padding-top:18px;padding-bottom:20px;font-family:${FONT};font-size:11px;line-height:1.55;color:${MUTED_TEXT}">${footerText}</td>` +
    (companyLogo ? `<td class="cms-stack cms-pad" width="150" valign="middle" align="right" style="width:150px;padding:18px 32px 20px 0">${companyLogo}</td>` : "") +
    `</tr></table></td></tr>`;

  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeText(fill(input.subject))}</title>` +
    `<style>@media only screen and (max-width:620px){.cms-wrap{width:100%!important}.cms-pad{padding-left:20px!important;padding-right:20px!important}` +
    `.cms-stack{display:block!important;width:100%!important;box-sizing:border-box}.cms-hero{padding:0 20px 20px!important;text-align:center}.cms-hero img{margin:0 auto;width:110px!important}}</style></head>` +
    `<body style="margin:0;padding:0;background:#eef0f2">` +
    (preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px;line-height:1px">${preheader}</div>` : "") +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef0f2"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" class="cms-wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;background:#ffffff;border-collapse:separate;border-radius:12px;overflow:hidden">` +
    `<tr><td class="cms-pad" style="${pad}padding-top:22px;padding-bottom:20px;background:#ffffff;border-radius:12px 12px 0 0">${logo}</td></tr>` +
    hero +
    `<tr><td class="cms-pad" style="${pad}padding-top:28px;padding-bottom:8px">` +
    (headline ? `<h1 style="${tagStyles(theme).h1}">${headline}</h1>` : "") +
    body +
    `</td></tr>` +
    (mandatoryHtml
      ? `<tr><td class="cms-pad" style="${pad}padding-top:8px;padding-bottom:20px"><div style="border-top:1px solid ${tint(theme.primary, 30)};padding-top:14px;font-family:${FONT};font-size:12px;line-height:1.5;color:${MUTED_TEXT}">${mandatoryHtml}</div></td></tr>`
      : "") +
    footer +
    `</table></td></tr></table></body></html>`
  );
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** Gmail cuts a message at about 102 KB; stay well under. */
export const MAX_EMAIL_HTML_BYTES = 100 * 1024;

export interface ThemeIssue { key: "mandatory" | "size" | "address" | "unsafe" | "images"; message: string }

/** What is wrong with a themed email, in words for the author or the reviewer. Empty when it is fine. */
export function themedEmailIssues(bodyHtml: string, rendered: string): ThemeIssue[] {
  const issues: ThemeIssue[] = [];
  const mandatory = [...sanitizeEmailHtml(bodyHtml).matchAll(MANDATORY_RE)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim()).join("");
  if (!mandatory) {
    issues.push({ key: "mandatory", message: "Add the Mandatory information block with the country's prescribing/legal text. A themed email cannot be published without it." });
  }
  const bytes = Buffer.byteLength(rendered, "utf8");
  if (bytes > MAX_EMAIL_HTML_BYTES) {
    issues.push({ key: "size", message: `The email is ${Math.round(bytes / 1024)} KB. Gmail cuts messages over about 100 KB, so shorten it.` });
  }
  const visible = rendered.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ");
  if (/https?:\/\/\S+/i.test(visible)) {
    issues.push({ key: "address", message: "A web address is visible in the text. Show a label and put the address in the link." });
  }
  if (/<\s*(script|iframe|form|object|embed)\b|\son[a-z]+\s*=|javascript:/i.test(rendered)) {
    issues.push({ key: "unsafe", message: "The email contains markup that email clients block." });
  }
  if (/<img[^>]+src=["']http:/i.test(rendered)) {
    issues.push({ key: "images", message: "The logos and picture load from an address that is not HTTPS, so mail apps may not show them. Set PUBLIC_BASE_URL to the public HTTPS address of this CMS." });
  }
  return issues;
}
