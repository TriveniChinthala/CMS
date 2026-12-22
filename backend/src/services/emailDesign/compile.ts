/**
 * The email compiler: one EmailDesign in, the email out — 600 px table HTML with inline styles (what every mail
 * client, Outlook included, renders faithfully) plus the plain-text part, built from the same blocks so both say
 * the same. Preview and publish call this same function, so what the designer sees is what is frozen.
 *
 * Pictures are stored in the design as CMS paths (/api/public-asset/...). The compiler keeps them relative unless
 * given an origin: the builder preview passes the request's own origin, and the CRM phase (Phase 4) substitutes
 * the public CMS address when a template is published. {{attachments}} stays in the HTML as a token inside its own
 * <div>, exactly the shape the Approved Email pipeline already replaces with document buttons (crmEmailThemes.ts).
 */
import { sanitizeEmailHtml, tint } from "../crmEmailThemes.js";
import { EMAIL_FONTS } from "./fonts.js";
import {
  EMAIL_WIDTH, HTML_MAX_BYTES, HTML_WARN_BYTES, allBlocks,
  type DesignIssue, type EmailBlock, type EmailDesign, type EmailRow,
} from "./design.js";

/** Bumped whenever output changes shape, so a frozen artefact names what built it. */
export const COMPILER_VERSION = "design-v1.1";

const FONTS: Record<EmailDesign["settings"]["font"], string> = Object.fromEntries(
  Object.entries(EMAIL_FONTS).map(([k, f]) => [k, f.stack]),
) as Record<EmailDesign["settings"]["font"], string>;
const MUTED = "#5b5b59";

const escapeText = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string): string => escapeText(s).replace(/"/g, "&quot;");

export interface CompileOptions {
  /** Origin to absolutise /api/... picture paths with (the preview passes the request's own). */
  assetBaseUrl?: string | null;
  /** Render sample document buttons where {{attachments}} sits, so the designer sees the look. */
  sampleDocuments?: boolean;
}

export interface CompiledEmail {
  html: string;
  text: string;
  bytes: number;
  /** Size findings only; structural ones come from validateDesign. */
  issues: DesignIssue[];
}

export function compileDesign(design: EmailDesign, opts: CompileOptions = {}): CompiledEmail {
  const { settings } = design;
  const font = FONTS[settings.font];
  const base = opts.assetBaseUrl?.trim().replace(/\/+$/, "") ?? "";
  const urlOf = (src: string | null | undefined): string | null => (src ? `${base}${src}` : null);
  const pad = "padding-left:32px;padding-right:32px;";

  const img = (src: string, alt: string, extra: string) =>
    `<img src="${escAttr(src)}" alt="${escAttr(alt)}" border="0" style="display:block;border:0;outline:none;text-decoration:none;${extra}">`;

  const renderBlock = (b: EmailBlock): string => {
    switch (b.type) {
      case "logo": {
        const url = urlOf(b.src);
        const inner = url
          ? img(url, b.alt ?? "", `width:${b.width ?? 200}px;max-width:100%;height:auto`)
          : `<span style="font-family:${font};font-size:22px;font-weight:700;color:${settings.ink}">${escapeText(b.alt || "Logo")}</span>`;
        return cell(`${pad}padding-top:20px;padding-bottom:16px`, align(b.align, inner), b.align);
      }
      case "hero": {
        const url = urlOf(b.src);
        const claim = b.text?.trim()
          ? `<div style="font-family:${font};font-size:${url ? 28 : 20}px;font-weight:700;line-height:1.2;color:${settings.onPrimary}">${escapeText(b.text.trim())}</div>` +
            (b.subtext?.trim() ? `<div style="font-family:${font};font-size:14px;line-height:1.4;margin-top:8px;color:${settings.onPrimary}">${escapeText(b.subtext.trim())}</div>` : "")
          : "";
        if (url) {
          return `<td style="background:${settings.primary};padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
            `<td class="cms-stack cms-pad" valign="middle" style="${pad}padding-top:24px;padding-bottom:24px">${claim}</td>` +
            `<td class="cms-stack" width="170" valign="middle" align="center" style="width:170px;padding:20px 28px 20px 0">` +
            img(url, b.alt ?? "", "width:120px;max-width:100%;height:auto;border-radius:14px;border:3px solid #ffffff") +
            `</td></tr></table></td>`;
        }
        return claim
          ? cell(`${pad}padding-top:14px;padding-bottom:14px;background:${settings.primary}`, claim)
          : cell(`height:8px;font-size:0;line-height:0;background:${settings.primary}`, "&nbsp;");
      }
      case "headline":
        return cell(`${pad}padding-top:22px;padding-bottom:6px`,
          `<h1 style="font-family:${font};font-size:22px;font-weight:700;line-height:1.3;margin:0;color:${settings.ink}">${escapeText(b.text ?? "")}</h1>`);
      case "text": {
        const palette = [settings.ink, settings.primary, settings.onPrimary, MUTED];
        // Pictures belong in an Image block (where the CMS-only rule is enforced); any <img>
        // smuggled into rich text is removed rather than fetched from who-knows-where.
        const html = styleParagraphs(sanitizeEmailHtml(stripInlineImages(b.html ?? ""), palette), font, settings.ink);
        return cell(`${pad}padding-top:10px;padding-bottom:10px`, html);
      }
      case "image": {
        const url = urlOf(b.src);
        if (!url) return "";
        const width = Math.min(b.width ?? EMAIL_WIDTH, EMAIL_WIDTH);
        let picture = img(url, b.alt ?? "", `width:${width}px;max-width:100%;height:auto;border-radius:8px`);
        if (b.href) picture = `<a href="${escAttr(b.href)}" style="text-decoration:none">${picture}</a>`;
        return cell(`${pad}padding-top:12px;padding-bottom:12px`, align(b.align, picture), b.align);
      }
      case "button": {
        const inner = `<a href="${escAttr(b.href ?? "#")}" style="display:inline-block;background:${settings.primary};color:${settings.onPrimary};font-family:${font};font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;padding:13px 24px;border-radius:26px">${escapeText(b.text ?? "")}</a>`;
        return cell(`${pad}padding-top:10px;padding-bottom:14px`, align(b.align, inner), b.align);
      }
      case "divider":
        return cell(`${pad}padding-top:10px;padding-bottom:10px`, `<div style="border-top:1px solid ${tint(settings.primary, 30)};font-size:0;line-height:0">&nbsp;</div>`);
      case "spacer":
        return cell(`height:${b.height ?? 16}px;font-size:0;line-height:0`, "&nbsp;");
      case "attachments": {
        if (opts.sampleDocuments) {
          const sample = ["Product brochure", "Prescribing information"]
            .map((label) => `<tr><td style="padding:0 0 10px"><a href="#" style="display:inline-block;background:${settings.primary};color:${settings.onPrimary};font-family:${font};font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;padding:13px 24px;border-radius:26px">${label}</a></td></tr>`)
            .join("");
          return cell(`${pad}padding-top:6px;padding-bottom:6px`, `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 10px">${sample}</table>`);
        }
        // The exact shape the Approved Email pipeline replaces with the real document buttons.
        return cell(`${pad}padding-top:6px;padding-bottom:6px`, `<div>{{attachments}}</div>`);
      }
      case "mandatory": {
        const palette = [settings.ink, settings.primary, MUTED];
        const inner = sanitizeEmailHtml(stripInlineImages(b.html ?? ""), palette)
          .replace(/<p\b[^>]*>/gi, `<p style="font-family:${font};font-size:12px;line-height:1.5;color:${MUTED};margin:0 0 8px">`);
        return cell(`${pad}padding-top:8px;padding-bottom:12px`,
          `<div data-cms-block="mandatory" style="border-top:1px solid ${tint(settings.primary, 30)};padding-top:14px;font-family:${font};font-size:12px;line-height:1.5;color:${MUTED}">${inner}</div>`);
      }
      case "html": {
        // The pasted email keeps its own look: no padding of ours, its pictures on the CMS address, and the
        // builder's editing markers stripped (they mean nothing to a mail app).
        const html = (b.html ?? "")
          .replace(/(<img\b[^>]*\bsrc=")(\/api\/public-(?:asset|brand)\/)/gi, `$1${base}$2`)
          .replace(/\sdata-cms-(?:edit|img|asset)="[^"]*"/g, "");
        return html ? `<td style="padding:0">${html}</td>` : "";
      }
      case "footer": {
        const url = urlOf(b.src);
        const lines = (b.lines ?? []).map((l) => escapeText(l)).join("<br>");
        return `<td style="padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">` +
          `<tr><td style="height:4px;font-size:0;line-height:0;background:${tint(settings.primary, 30)}">&nbsp;</td></tr>` +
          `<tr><td style="height:8px;font-size:0;line-height:0;background:${settings.primary}">&nbsp;</td></tr>` +
          `<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>` +
          `<td class="cms-stack cms-pad" valign="middle" style="${pad}padding-top:18px;padding-bottom:20px;font-family:${font};font-size:11px;line-height:1.55;color:${MUTED}">${lines}</td>` +
          (url ? `<td class="cms-stack cms-pad" width="150" valign="middle" align="right" style="width:150px;padding:18px 32px 20px 0">${img(url, b.alt ?? "", "width:120px;max-width:100%;height:auto")}</td>` : "") +
          `</tr></table></td></tr></table></td>`;
      }
    }
  };

  const cell = (style: string, inner: string, al?: string): string =>
    `<td${al && al !== "left" ? ` align="${al}"` : ""} class="cms-pad" style="${style}">${inner}</td>`;
  const align = (al: EmailBlock["align"], inner: string): string =>
    al === "center" ? `<div style="text-align:center">${inner}</div>` : al === "right" ? `<div style="text-align:right">${inner}</div>` : inner;

  const renderRow = (row: EmailRow): string => {
    const bg = row.background === "primary" ? settings.primary : row.background && row.background !== "none" ? row.background : "";
    const bgStyle = bg ? `background:${bg}` : "";
    const cells = (blocks: EmailBlock[]): string =>
      blocks.map((b) => { const c = renderBlock(b); return c ? `<tr>${c}</tr>` : ""; }).join("");
    if (row.columns.length === 1) {
      return `<tr><td style="padding:0;${bgStyle}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${cells(row.columns[0].blocks)}</table></td></tr>`;
    }
    const tds = row.columns
      .map((c) => `<td class="cms-stack" valign="top" width="${c.width}%" style="width:${c.width}%"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${cells(c.blocks)}</table></td>`)
      .join("");
    return `<tr><td style="padding:0;${bgStyle}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${tds}</tr></table></td></tr>`;
  };

  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title></title>` +
    `<style>@media only screen and (max-width:620px){.cms-wrap{width:100%!important}.cms-pad{padding-left:20px!important;padding-right:20px!important}` +
    // box-sizing: a stacked cell keeps its padding INSIDE the full width (else a padded 100% cell overflows the card).
    `.cms-stack{display:block!important;width:100%!important;box-sizing:border-box!important}}</style>` +
    // Pasted HTML brings its own mobile rules.
    allBlocks(design).filter((b) => b.type === "html" && b.css).map((b) => `<style>${b.css}</style>`).join("") +
    `</head>` +
    `<body style="margin:0;padding:0;background:${settings.background}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${settings.background}"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" class="cms-wrap" width="${EMAIL_WIDTH}" cellpadding="0" cellspacing="0" border="0" style="width:${EMAIL_WIDTH}px;max-width:100%;background:#ffffff;border-radius:12px">` +
    design.rows.map(renderRow).join("") +
    `</table></td></tr></table></body></html>`;

  const text = plainText(design);
  const bytes = Buffer.byteLength(html, "utf8");
  const issues: DesignIssue[] = [];
  if (bytes > HTML_MAX_BYTES) {
    issues.push({ level: "block", key: "too_large", message: `The email is ${Math.round(bytes / 1024)} KB; Gmail cuts emails off near 102 KB. Shorten it.` });
  } else if (bytes > HTML_WARN_BYTES) {
    issues.push({ level: "warn", key: "getting_large", message: `The email is ${Math.round(bytes / 1024)} KB; past about 100 KB Gmail cuts it off.` });
  }
  return { html, text, bytes, issues };
}

const stripInlineImages = (html: string): string => html.replace(/<img\b[^>]*>/gi, "");

/** Strip limited HTML down to readable text (the text/plain part says the same as the HTML). */
const htmlToText = (html: string): string =>
  html
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-4]|tr)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function plainText(design: EmailDesign): string {
  const parts: string[] = [];
  for (const b of allBlocks(design)) {
    switch (b.type) {
      case "hero":
        if (b.text?.trim()) parts.push([b.text.trim(), b.subtext?.trim()].filter(Boolean).join("\n"));
        break;
      case "headline":
        if (b.text?.trim()) parts.push(b.text.trim());
        break;
      case "text":
      case "html":
      case "mandatory": {
        const t = htmlToText(b.html ?? "");
        if (t) parts.push(t);
        break;
      }
      case "button":
        if (b.text?.trim()) parts.push(b.href ? `${b.text.trim()} (${b.href})` : b.text.trim());
        break;
      case "attachments":
        parts.push("{{attachments}}");
        break;
      case "footer":
        if ((b.lines ?? []).length > 0) parts.push((b.lines ?? []).join("\n"));
        break;
      default:
        break;
    }
  }
  return parts.join("\n\n");
}

/** Give bare rich-text tags the email's font and colour so Outlook does not fall back to Times New Roman. */
function styleParagraphs(html: string, font: string, ink: string): string {
  const body = `font-family:${font};font-size:14px;line-height:1.6;color:${ink};`;
  return html
    .replace(/<p\b(?![^>]*style=)/gi, `<p style="${body}margin:0 0 12px"`)
    .replace(/<(ul|ol)\b(?![^>]*style=)/gi, `<$1 style="${body}margin:0 0 12px;padding-left:22px"`)
    .replace(/<li\b(?![^>]*style=)/gi, `<li style="${body.replace(/margin[^;]*;/, "")}margin:0 0 6px"`)
    .replace(/<h2\b(?![^>]*style=)/gi, `<h2 style="font-family:${font};font-size:18px;font-weight:700;line-height:1.35;color:${ink};margin:0 0 10px"`)
    .replace(/<a\b(?![^>]*style=)/gi, `<a style="color:${ink};text-decoration:underline"`);
}
