/**
 * CRM Email Builder — Roadmap #96.
 *
 * "Visual drag-drop email builder using approved modules."
 *
 * Renders a document's module composition (Roadmap #97,
 * services/modularContent.ts) into HTML that will survive a real mail client.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS NOT AN EXTENSION OF THE FABRIC.JS TEMPLATE EDITOR
 * ---------------------------------------------------------------------------
 * The obvious-looking reuse — "there is already a visual editor, extend it" —
 * was considered and is wrong, and the reason is structural rather than a
 * matter of effort.
 *
 * The existing Template/Design Editor (frontend/src/pages/DesignEditor.tsx,
 * services/designTemplates.ts, services/designRender.ts) is an ABSOLUTELY
 * POSITIONED CANVAS. design_instances.canvas_data is an array of Fabric object
 * descriptors carrying left/top/width/height/scaleX/scaleY, and designRender.ts
 * turns each one into a pdfmake element with `absolutePosition: { x, y }`. That
 * model is exactly right for a print or creative layout, where the page is a
 * fixed rectangle and the renderer controls every pixel.
 *
 * It is exactly wrong for email. Email HTML is rendered by clients with no
 * shared engine — Outlook on Windows uses Microsoft Word's — and absolute
 * positioning is among the first things they discard. Nested tables in normal
 * flow are what actually works, everywhere, and have been for twenty years.
 * Translating a canvas of absolute coordinates into flowed tables is not an
 * extension of that editor, it is a different renderer that happens to read the
 * same JSON badly: two objects whose rectangles overlap have a defined meaning
 * on a canvas (z-order) and none at all in a table row.
 *
 * So email gets its own, much simpler, block model — which it was always going
 * to need, because an email is a VERTICAL STACK, not a canvas. That is also why
 * the composition it renders is document_modules, which is already an ordered
 * list: the data model the email builder needs is the one Modular Content
 * built, and this module adds no storage of its own.
 *
 * ---------------------------------------------------------------------------
 * SCOPE, STATED PLAINLY
 * ---------------------------------------------------------------------------
 * This is an ORDERED LIST OF BLOCKS with add / remove / reorder and a live
 * preview, not a free-form pixel-positioned WYSIWYG canvas. That is a
 * deliberate reduction of the roadmap's "drag-drop", and the justification is
 * the paragraph above: an email IS a vertical stack of blocks, so a canvas
 * would let an author express layouts that no mail client can render, and the
 * builder's job would then be to silently discard what they did. The frontend
 * reorders with explicit move controls rather than HTML5 drag-and-drop —
 * honestly less slick, and the ordering semantics are identical.
 *
 * There is also NO per-block styling. Each module type renders with one fixed,
 * email-safe inline style. Per-block colour and spacing controls are the next
 * obvious increment and are deliberately not in this change: they would need
 * their own storage, their own validation and their own approval question (is a
 * restyled approved module still the approved module?), none of which the
 * roadmap line asks for.
 *
 * ---------------------------------------------------------------------------
 * INLINE STYLES ARE NOT A STYLE CHOICE
 * ---------------------------------------------------------------------------
 * Gmail's web client strips <style> blocks from the document head, and several
 * others rewrite or scope them unpredictably. Every declaration this renderer
 * emits therefore lives in a `style="..."` attribute on the element it applies
 * to. There is no <style> element in the output and no class attribute, and the
 * tests assert both — an assertion that the CSS is "inline" is worth nothing
 * unless something checks that no stylesheet crept back in.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { listDocumentModules, type DocumentModuleRow } from "./modularContent.js";

export interface EmailRenderOptions {
  /** Defaults to the document's title. */
  subject?: string;
  /** Overall content width in px. 600 is the long-standing safe default. */
  width?: number;
  /**
   * Include modules whose library status has drifted off 'approved'.
   * Defaults to true for a PREVIEW (an author must be able to see what is
   * actually in the document) and is forced false by the send path.
   */
  includeDrifted?: boolean;
}

export interface EmailRenderResult {
  subject: string;
  html: string;
  /** Plain-text alternative, built from the same blocks in the same order. */
  text: string;
  blockCount: number;
  /** Modules included in the render whose library status is no longer approved. */
  driftedModules: Array<{ text_asset_id: number; name: string; module_status: string }>;
}

export const DEFAULT_EMAIL_WIDTH = 600;

// ---------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------

/**
 * HTML-escape a module's text.
 *
 * Module content is author-entered and reviewer-approved PROSE, not markup. It
 * reaches this renderer and then a mail client, so an unescaped `<` would at
 * best break the layout and at worst inject markup into a message that carries
 * the tenant's name. Escaping here rather than at authoring time keeps the
 * stored text exactly as the reviewer approved it.
 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escape for an attribute value that is a URL. */
function escapeUrl(s: string): string {
  return escapeHtml(s.trim());
}

/**
 * Paragraph-ise plain text: blank lines become separate <p> elements, single
 * newlines become <br>. Without this a multi-paragraph copy block renders as
 * one run-on wall of text, because HTML collapses whitespace.
 */
function toParagraphs(text: string, style: string): string {
  const paras = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length === 0) return "";
  return paras
    .map((p) => `<p style="${style}">${escapeHtml(p).replace(/\n/g, "<br />")}</p>`)
    .join("");
}

// ---------------------------------------------------------------------------
// Per-type block styles
// ---------------------------------------------------------------------------
//
// One fixed style per module type. Deliberately conservative: web-safe font
// stacks (a mail client will not download a webfont), px rather than rem
// (Outlook's engine does not resolve rem reliably), explicit colours (a client
// in dark mode otherwise inverts unpredictably), and margin:0 with padding on
// the containing cell rather than collapsing margins between blocks.

const FONT_STACK = "Arial, Helvetica, sans-serif";
const TEXT_COLOR = "#1f2933";
const MUTED_COLOR = "#52606d";
const ACCENT_COLOR = "#0b5cab";

const STYLES = {
  headline: `margin:0;font-family:${FONT_STACK};font-size:24px;line-height:32px;font-weight:bold;color:${TEXT_COLOR};`,
  copy: `margin:0 0 12px 0;font-family:${FONT_STACK};font-size:15px;line-height:23px;color:${TEXT_COLOR};`,
  boilerplate: `margin:0 0 8px 0;font-family:${FONT_STACK};font-size:12px;line-height:18px;color:${MUTED_COLOR};`,
  claim: `margin:0 0 12px 0;font-family:${FONT_STACK};font-size:15px;line-height:23px;color:${TEXT_COLOR};`,
  ctaLink: `display:inline-block;font-family:${FONT_STACK};font-size:15px;line-height:20px;font-weight:bold;color:#ffffff;background-color:${ACCENT_COLOR};padding:12px 22px;text-decoration:none;border-radius:4px;`,
  ctaCell: "padding:8px 24px 20px 24px;",
  cell: "padding:8px 24px;",
  imageCell: "padding:8px 24px;",
  image: "display:block;border:0;outline:none;text-decoration:none;max-width:100%;height:auto;",
  claimCell: `padding:8px 24px;border-left:3px solid ${ACCENT_COLOR};`,
} as const;

// ---------------------------------------------------------------------------
// Block rendering
// ---------------------------------------------------------------------------

function renderBlock(module: DocumentModuleRow, width: number): string {
  const payload = module.module_payload ?? {};

  switch (module.asset_type) {
    case "headline":
      return `<tr><td style="${STYLES.cell}"><h1 style="${STYLES.headline}">${escapeHtml(module.content.trim())}</h1></td></tr>`;

    case "cta": {
      // An <a> styled as a button, not a <button>: a form control does not
      // survive an email client, and several strip it entirely.
      const href = typeof payload.href === "string" ? payload.href : "";
      const label = escapeHtml(module.content.trim());
      const inner = href
        ? `<a href="${escapeUrl(href)}" style="${STYLES.ctaLink}">${label}</a>`
        : `<span style="${STYLES.ctaLink}">${label}</span>`;
      return `<tr><td style="${STYLES.ctaCell}">${inner}</td></tr>`;
    }

    case "image": {
      const src = typeof payload.src === "string" ? payload.src : "";
      if (!src) return "";
      // alt falls back to `content`, which for an image module IS the alt text /
      // caption the reviewer approved. Many clients block images by default, so
      // the alt text is what a large share of recipients actually see.
      const alt = escapeHtml(
        (typeof payload.alt === "string" && payload.alt) || module.content.trim(),
      );
      const rawWidth = Number(payload.width);
      // Never wider than the email body, whatever the module says.
      const imgWidth = Number.isInteger(rawWidth) && rawWidth > 0
        ? Math.min(rawWidth, width - 48)
        : width - 48;
      // The width ATTRIBUTE as well as the style: Outlook's engine reads the
      // attribute and ignores the CSS.
      const img = `<img src="${escapeUrl(src)}" alt="${alt}" width="${imgWidth}" style="${STYLES.image}width:${imgWidth}px;" />`;
      const href = typeof payload.href === "string" ? payload.href : "";
      const inner = href ? `<a href="${escapeUrl(href)}">${img}</a>` : img;
      return `<tr><td style="${STYLES.imageCell}">${inner}</td></tr>`;
    }

    case "claim_block":
      // Rendered from the module's own `content` — the claim text AS APPROVED
      // IN THIS MODULE — and never by joining claims.claim_text at render time.
      // See migration 089: what was approved must not change underneath a
      // document that already carries it.
      return `<tr><td style="${STYLES.claimCell}">${toParagraphs(module.content, STYLES.claim)}</td></tr>`;

    case "boilerplate":
      return `<tr><td style="${STYLES.cell}">${toParagraphs(module.content, STYLES.boilerplate)}</td></tr>`;

    case "copy_block":
    default:
      return `<tr><td style="${STYLES.cell}">${toParagraphs(module.content, STYLES.copy)}</td></tr>`;
  }
}

function renderBlockText(module: DocumentModuleRow): string {
  const payload = module.module_payload ?? {};
  if (module.asset_type === "image") {
    const alt = (typeof payload.alt === "string" && payload.alt) || module.content.trim();
    return alt ? `[${alt}]` : "";
  }
  if (module.asset_type === "cta") {
    const href = typeof payload.href === "string" ? payload.href : "";
    return href ? `${module.content.trim()}: ${href}` : module.content.trim();
  }
  return module.content.trim();
}

// ---------------------------------------------------------------------------
// Document rendering
// ---------------------------------------------------------------------------

/**
 * The outer scaffold.
 *
 * A full-width table wrapping a fixed-width table is the standard email
 * skeleton, and every attribute on it is load-bearing somewhere:
 * cellpadding/cellspacing/border="0" because Outlook applies non-zero defaults,
 * role="presentation" so screen readers do not announce the layout tables as
 * data tables, and the outer bgcolor as an attribute as well as a style.
 */
function wrap(subject: string, width: number, rows: string): string {
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f5f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f5f7" style="margin:0;padding:0;background-color:#f4f5f7;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="${width}" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:${width}px;max-width:100%;background-color:#ffffff;border-radius:6px;">
${rows}
</table>
</td></tr>
</table>
</body>
</html>`;
}

/**
 * Render a document's module composition as an email.
 *
 * Reads the composition through `listDocumentModules`, so the order is the
 * stored order and the drift flags come from the one place that computes them.
 * This module owns no storage: an email IS its module list.
 */
export async function renderDocumentEmail(
  tdb: TenantDb,
  documentId: number,
  options: EmailRenderOptions = {},
): Promise<EmailRenderResult> {
  const width = Number.isInteger(options.width) && options.width! >= 320 && options.width! <= 900
    ? options.width!
    : DEFAULT_EMAIL_WIDTH;

  const doc = await tdb.get<{ id: number; title: string }>(
    "SELECT id, title FROM documents WHERE id = ?", [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const subject = (options.subject ?? "").trim() || doc.title;
  const all = await listDocumentModules(tdb, documentId);
  const includeDrifted = options.includeDrifted !== false;
  const modules = includeDrifted ? all : all.filter((m) => !m.needs_attention);

  const driftedModules = modules
    .filter((m) => m.needs_attention)
    .map((m) => ({
      text_asset_id: m.text_asset_id,
      name: m.name,
      module_status: m.module_status as string,
    }));

  const rows = modules.map((m) => renderBlock(m, width)).filter(Boolean).join("\n");
  const text = modules
    .map(renderBlockText)
    .filter(Boolean)
    .join("\n\n");

  return {
    subject,
    html: wrap(subject, width, rows),
    text,
    blockCount: modules.length,
    driftedModules,
  };
}
