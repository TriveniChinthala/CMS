/**
 * Pasted HTML (plan Phase 5): an email designed elsewhere comes into the CMS as a "Custom HTML" block.
 *
 * cleanEmailHtml parses the paste with a real HTML parser (parse5) and CSS parser (postcss), keeps what
 * makes an email look right — tables, inline styles, mobile @media rules — and drops everything that is
 * unsafe or cannot reach a doctor honestly: scripts, forms, frames, SVG, event handlers, outside
 * stylesheets and fonts, tracking pixels, conditional (Outlook-only) comments, hidden text, and links that
 * are not https / mailto / tel. Pictures must come from the asset library: a CMS picture path is kept, any
 * other picture is listed so importOutsideImages (htmlImportImages.ts) can copy it into the library as a draft.
 *
 * It also marks the editable places — text areas (data-cms-edit), pictures (data-cms-img) — so the builder
 * can let a business user change words, links and pictures without touching the structure. The function is
 * idempotent (cleaning clean output returns it unchanged) and the design model runs it on EVERY parse, so a
 * hand-crafted save can never carry anything the import would have removed. The compiler strips the markers.
 */
import { parse, parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import postcss from "postcss";
import { emailFontFor, type EmailFont } from "./fonts.js";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];

/** The largest paste the import takes (before cleaning). */
export const MAX_IMPORT_HTML = 300 * 1024;
/** The cleaned block's limits (the whole compiled email must stay under ~100 KB anyway). */
export const MAX_BLOCK_HTML = 150 * 1024;
export const MAX_BLOCK_CSS = 20 * 1024;

/** Removed together with everything inside them. */
const DROP_WITH_CONTENT = new Set([
  "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "select",
  "textarea", "option", "optgroup", "svg", "math", "link", "meta", "base", "title", "video", "audio", "canvas",
  "template", "map", "area", "dialog", "source", "track", "head", "style", "xml", "o:p",
]);
/** Kept as they are (with their allowed attributes). Anything else is unwrapped: its content stays. */
const KEEP = new Set([
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col",
  "div", "span", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "strike", "sub", "sup", "small", "big", "font", "center",
  "a", "img", "ul", "ol", "li", "blockquote", "pre", "code",
  "section", "article", "header", "footer", "main", "nav", "figure", "figcaption", "address",
  "abbr", "cite", "q", "mark", "del", "ins", "wbr",
]);
const GLOBAL_ATTRS = new Set([
  "style", "class", "align", "valign", "width", "height", "bgcolor", "color", "border", "dir", "lang", "title",
  "role", "face", "size", "cellpadding", "cellspacing", "colspan", "rowspan", "nowrap",
  "data-cms-edit",
]);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href", "target"]),
  img: new Set(["src", "alt", "data-cms-img", "data-cms-asset"]),
};
/** Elements whose own text is an editable area. */
const TEXT_AREAS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th", "div", "span", "a", "font", "blockquote", "center",
  "caption", "figcaption", "address", "strong", "b", "em", "i", "u", "small", "big", "section", "article", "header", "footer",
]);

const CMS_PICTURE = /^\/api\/(public-asset|public-brand)\/[A-Za-z0-9._-]+$/;
const CMS_PICTURE_ABS = /^https?:\/\/[^/]+(\/api\/(?:public-asset|public-brand)\/[A-Za-z0-9._-]+)$/i;
const SAFE_LINK = /^(https:\/\/|mailto:|tel:)/i;
const UNSAFE_CSS_VALUE = /url\s*\(|expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import/i;

export interface OutsideImage {
  /** The picture's data-cms-img marker in the cleaned HTML. */
  marker: string;
  /** Where it pointed (an http(s) address, or "data:" for an embedded picture). */
  url: string;
}

export interface HtmlImportReport {
  /** What was taken out, as a person reads it: "3 scripts", "1 form". */
  removed: Array<{ what: string; count: number }>;
  /** Pictures that are not from the asset library (copied in as drafts by importOutsideImages). */
  outsideImages: OutsideImage[];
  /** Things to know that were not removed. */
  warnings: string[];
}

export interface CleanedHtml {
  html: string;
  css: string;
  report: HtmlImportReport;
  /** The pasted email's own look (see pastedLook): what a whole-email import gives the layout. */
  look: PastedLook;
}

/** Colours (#rrggbb) and font read from a pasted email, in the layout settings' terms. */
export interface PastedLook {
  primary?: string;
  onPrimary?: string;
  ink?: string;
  background?: string;
  font?: EmailFont;
}

const attr = (el: Element, name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value;
const setAttr = (el: Element, name: string, value: string): void => {
  const a = el.attrs.find((x) => x.name === name);
  if (a) a.value = value;
  else el.attrs.push({ name, value });
};
const dropAttr = (el: Element, name: string): void => {
  el.attrs = el.attrs.filter((a) => a.name !== name);
};
const isElement = (n: Node): n is Element => "tagName" in n;
const textOf = (n: Node): string => {
  if (n.nodeName === "#text") return (n as DefaultTreeAdapterMap["textNode"]).value;
  return "childNodes" in n ? (n as ParentNode).childNodes.map(textOf).join("") : "";
};

/** Significant children: elements, and text that is not just white space. */
const significant = (p: ParentNode): Node[] =>
  p.childNodes.filter((c) => isElement(c) || (c.nodeName === "#text" && (c as DefaultTreeAdapterMap["textNode"]).value.trim() !== ""));

/** A table's cells, through thead/tbody/tfoot. */
function cellsOf(table: Element): Element[] {
  const rows: Element[] = [];
  for (const c of table.childNodes) {
    if (!isElement(c)) continue;
    if (c.tagName === "tr") rows.push(c);
    else if (["thead", "tbody", "tfoot"].includes(c.tagName)) for (const r of c.childNodes) if (isElement(r) && r.tagName === "tr") rows.push(r);
  }
  return rows.flatMap((r) => r.childNodes.filter((c): c is Element => isElement(c) && (c.tagName === "td" || c.tagName === "th")));
}

/** The email's own width in px, from width="600" or style width:600px (null when it has none). */
function fixedWidth(el: Element): number | null {
  const a = Number((attr(el, "width") ?? "").replace(/px$/i, ""));
  if (Number.isFinite(a) && a > 0 && !/%/.test(attr(el, "width") ?? "")) return a;
  const m = /(?:^|;)\s*width\s*:\s*(\d+)px/i.exec(attr(el, "style") ?? "");
  return m ? Number(m[1]) : null;
}

/**
 * A whole email arrives in its own frame: a full-width background table centring a ~600 px card. The CMS
 * email already IS that frame (its own 600 px card), so the pasted frame would put a card inside a card —
 * narrower than the blocks after it. Find the card (descending through single-child wrappers and
 * single-cell tables) and keep only it, stretched to the full width. Returns true when it unwrapped.
 */
function unwrapEmailFrame(root: ParentNode, frame: { background?: string } = {}): boolean {
  let container: ParentNode = root;
  const noteBackground = (el: Element) => {
    const bg = colourOf(attr(el, "bgcolor")) ?? colourOf(/background(?:-color)?\s*:\s*([^;]+)/i.exec(attr(el, "style") ?? "")?.[1]);
    if (bg) frame.background = bg;
  };
  for (let depth = 0; depth < 8; depth++) {
    const kids = significant(container);
    if (kids.length !== 1 || !isElement(kids[0])) return false;
    const el = kids[0] as Element;
    if (el.tagName === "div" || el.tagName === "center") { noteBackground(el); container = el; continue; }
    if (el.tagName !== "table") return false;
    const w = fixedWidth(el);
    if (w !== null && w >= 480 && w <= 720) {
      // The card: keep it, full width (the CMS card around it is 600 px), no rounded corners of its own.
      setAttr(el, "width", "100%");
      const style = (attr(el, "style") ?? "")
        .split(";")
        .filter((d) => d.trim() && !/^\s*(width|max-width|border-radius|margin)\s*:/i.test(d))
        .concat(["width:100%"])
        .join(";");
      setAttr(el, "style", style);
      for (const c of cellsOf(el)) {
        // Rounded corners on its first/last band belonged to the outer card too.
        const cs = attr(c, "style");
        if (cs && /border-radius/i.test(cs)) setAttr(c, "style", cs.split(";").filter((d) => !/^\s*border-radius\s*:/i.test(d)).join(";"));
      }
      root.childNodes = [el];
      (el as { parentNode: ParentNode | null }).parentNode = root;
      return true;
    }
    const cells = cellsOf(el);
    if (cells.length !== 1) return false;
    noteBackground(el);
    noteBackground(cells[0]);
    container = cells[0];
  }
  return false;
}

/** A CSS or bgcolor colour as #rrggbb (null for anything else: names, rgb(), gradients). */
function colourOf(v: string | undefined): string | null {
  const m = /^\s*#([0-9a-f]{3}|[0-9a-f]{6})\s*(?:!important)?\s*$/i.exec(v ?? "");
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split("").map((c) => c + c).join("") : m[1];
  return `#${h.toLowerCase()}`;
}

/** Relative lightness 0..1 and colourfulness 0..1 of a #rrggbb colour. */
function tone(hex: string): { light: number; sat: number } {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return { light: 0.2126 * r + 0.7152 * g + 0.0722 * b, sat: max === 0 ? 0 : (max - min) / max };
}

/**
 * The pasted email's look, so the layout's own blocks (buttons, mandatory information, footer) match it:
 * the brand colour = the most used colourful background, the body text = the most used dark text colour,
 * the font = the family the email names first. Anything not found is left to the layout.
 */
export function pastedLook(html: string, frameBackground?: string): PastedLook {
  const look: PastedLook = {};
  const tally = (re: RegExp): Map<string, number> => {
    const n = new Map<string, number>();
    for (const m of html.matchAll(re)) {
      const c = colourOf(m[1]);
      if (c) n.set(c, (n.get(c) ?? 0) + 1);
    }
    return n;
  };
  const top = (n: Map<string, number>, keep: (c: string) => boolean): string | undefined =>
    [...n.entries()].filter(([c]) => keep(c)).sort((a, b) => b[1] - a[1])[0]?.[0];

  const backgrounds = tally(/(?:background(?:-color)?\s*:\s*|bgcolor=")(#[0-9a-f]{3,6})/gi);
  const primary = top(backgrounds, (c) => { const t = tone(c); return t.sat > 0.25 && t.light < 0.8; });
  if (primary) {
    look.primary = primary;
    look.onPrimary = tone(primary).light < 0.55 ? "#ffffff" : "#1f2937";
  }
  const ink = top(tally(/(?:^|[;"\s])color\s*:\s*(#[0-9a-f]{3,6})/gi), (c) => tone(c).light < 0.35);
  if (ink) look.ink = ink;
  if (frameBackground && tone(frameBackground).light > 0.6) look.background = frameBackground;
  const family = /font-family\s*:\s*([^;"]+)/i.exec(html.replace(/&quot;/g, "'"))?.[1] ?? "";
  const font = family ? emailFontFor(family) : undefined;
  if (font) look.font = font;
  return look;
}

/** Clean one style attribute; returns the kept declarations and whether they hide the element. */
function cleanStyle(value: string): { style: string; hidden: boolean; dropped: boolean } {
  let hidden = false;
  let dropped = false;
  const kept: string[] = [];
  for (const part of value.split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const val = part.slice(i + 1).trim();
    if (!prop || !val || !/^[a-z-]+$/.test(prop)) continue;
    if (UNSAFE_CSS_VALUE.test(val) || prop === "behavior" || prop === "-moz-binding") {
      dropped = true;
      continue;
    }
    const v = val.toLowerCase().replace(/\s*!important$/, "");
    if (
      (prop === "display" && v === "none") || (prop === "visibility" && v === "hidden") ||
      (prop === "opacity" && /^0(\.0*)?$/.test(v)) || (prop === "font-size" && /^0(px|pt|em|rem|%)?$/.test(v)) ||
      (prop === "max-height" && /^0(px)?$/.test(v)) || (prop === "mso-hide" && v === "all")
    ) {
      hidden = true;
    }
    kept.push(`${prop}:${val}`);
  }
  return { style: kept.join(";"), hidden, dropped };
}

/** Keep mobile rules and plain selectors; drop imports, outside fonts and anything that loads or runs. */
function cleanCss(css: string, count: (what: string) => void): string {
  if (!css.trim()) return "";
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    count("unreadable style sheet");
    return "";
  }
  root.walkAtRules((at) => {
    const name = at.name.toLowerCase();
    if (name === "media" || name === "supports") return;
    count(name === "font-face" ? "outside font" : name === "import" ? "outside style sheet" : `@${name} rule`);
    at.remove();
  });
  root.walkDecls((d) => {
    if (UNSAFE_CSS_VALUE.test(d.value) || d.prop.toLowerCase() === "behavior" || d.prop.toLowerCase() === "-moz-binding") {
      count("style that loads or runs something");
      d.remove();
    }
  });
  root.walkComments((c) => { c.remove(); });
  root.walkRules((r) => {
    const PAGE = /^(html|body|:root|\*)$/i;
    const kept = r.selectors
      .map((sel) => sel.trim().replace(/^(?:html\s+)?body\s+/i, "").replace(/^html\s+/i, ""))
      .filter((sel) => sel && !PAGE.test(sel) && !/^(html|body)\s*,/i.test(sel));
    if (kept.length === 0) { count("page-wide style"); r.remove(); return; }
    if (kept.join(",") !== r.selectors.map((x) => x.trim()).join(",")) r.selectors = kept;
  });
  root.walkRules((r) => { if (!r.nodes || r.nodes.length === 0) r.remove(); });
  // Single quotes only: the wire format turns a double quote in text into &quot;, which CSS would not read.
  return root.toString().trim().replace(/"/g, "'");
}

const PLURAL: Record<string, string> = {
  "hidden text": "hidden text blocks",
  "video or sound": "videos or sounds",
  "style that loads or runs something": "styles that load or run something",
  "link that is not https, mail or phone": "links that are not https, mail or phone",
};
const label = (what: string, n: number): string => (n === 1 ? what : PLURAL[what] ?? `${what}s`);

/**
 * Clean pasted email HTML. `whole` = a complete email (its <head> styles are kept as the block's CSS); a
 * fragment otherwise. Throws on input larger than MAX_IMPORT_HTML.
 */
export function cleanEmailHtml(input: string, opts: { css?: string } = {}): CleanedHtml {
  if (input.length > MAX_IMPORT_HTML) {
    throw new Error(`The HTML is ${Math.round(input.length / 1024)} KB; the import takes up to ${MAX_IMPORT_HTML / 1024} KB.`);
  }
  const counts = new Map<string, number>();
  const count = (what: string, n = 1) => counts.set(what, (counts.get(what) ?? 0) + n);
  const warnings: string[] = [];
  const outsideImages: OutsideImage[] = [];
  let hiddenText = 0;

  // A whole document: its body is the content and every <style> (head or body) is the block's CSS.
  const isDocument = /<\s*(html|body|head)\b/i.test(input) || /^\s*<!doctype/i.test(input);
  const doc = isDocument ? parse(input) : null;
  const styles: string[] = opts.css ? [opts.css] : [];
  const collectStyles = (n: Node): void => {
    if (isElement(n) && n.tagName === "style") styles.push(textOf(n));
    if ("childNodes" in n) for (const c of (n as ParentNode).childNodes) collectStyles(c);
    if (isElement(n) && n.tagName === "template") collectStyles((n as unknown as { content: Node }).content);
  };
  let root: ParentNode;
  if (doc) {
    collectStyles(doc);
    const html = doc.childNodes.find((n) => isElement(n) && n.tagName === "html") as Element | undefined;
    const body = html?.childNodes.find((n) => isElement(n) && n.tagName === "body") as Element | undefined;
    // The head is dropped whole; what it carried that matters is still reported.
    const head = html?.childNodes.find((n) => isElement(n) && n.tagName === "head") as Element | undefined;
    for (const h of head?.childNodes ?? []) {
      if (isElement(h) && (h.tagName === "script" || h.tagName === "noscript")) count("script");
      if (isElement(h) && h.tagName === "link") count("outside style sheet");
    }
    if (body && body.attrs.some((a) => /^on/i.test(a.name))) count("event handler", body.attrs.filter((a) => /^on/i.test(a.name)).length);
    root = parseFragment("");
    root.childNodes = body ? body.childNodes : [];
    for (const c of root.childNodes) (c as { parentNode: ParentNode | null }).parentNode = root;
    // The body's own background travels on a wrapper, so the email keeps its look.
    const bg = body ? attr(body, "bgcolor") ?? /background(?:-color)?\s*:\s*(#[0-9a-f]{3,6}|[a-z]+)/i.exec(attr(body, "style") ?? "")?.[1] : undefined;
    if (bg && /^(#[0-9a-f]{3,6}|[a-z]+)$/i.test(bg)) {
      const wrap = parseFragment(`<div style="background:${bg}"></div>`).childNodes[0] as Element;
      wrap.childNodes = root.childNodes;
      for (const c of wrap.childNodes) (c as { parentNode: ParentNode | null }).parentNode = wrap;
      root.childNodes = [wrap];
      (wrap as { parentNode: ParentNode | null }).parentNode = root;
    }
  } else {
    root = parseFragment(input);
    collectStyles(root);
  }

  const used = { edit: new Set<number>(), img: new Set<number>() };
  const markerNo = (v: string | undefined, prefix: string): number | null => {
    const m = v ? new RegExp(`^${prefix}(\\d{1,6})$`).exec(v) : null;
    return m ? Number(m[1]) : null;
  };

  // Pass 1: clean. Children are rebuilt so elements can be dropped or unwrapped in place.
  const clean = (parent: ParentNode): void => {
    type Child = DefaultTreeAdapterMap["childNode"];
    const out: Child[] = [];
    for (const n of parent.childNodes) {
      if (n.nodeName === "#comment") {
        const data = (n as DefaultTreeAdapterMap["commentNode"]).data;
        if (/^\s*\[if\b/i.test(data) || /<!\[endif\]/i.test(data)) count("Outlook-only section");
        continue;
      }
      if (n.nodeName === "#text") { out.push(n); continue; }
      if (!isElement(n)) continue;
      const tag = n.tagName.toLowerCase();
      if (DROP_WITH_CONTENT.has(tag)) {
        if (tag === "style") continue; // collected as CSS already
        count(tag === "script" || tag === "noscript" ? "script"
          : tag === "form" ? "form"
          : ["input", "select", "textarea", "option", "optgroup"].includes(tag) ? "form field"
          : ["iframe", "frame", "frameset", "object", "embed", "applet"].includes(tag) ? "frame"
          : tag === "svg" ? "SVG drawing"
          : tag === "link" ? "outside style sheet"
          : ["video", "audio", "source", "track"].includes(tag) ? "video or sound"
          : ["meta", "base", "title", "head", "xml", "o:p"].includes(tag) ? "page setting"
          : `${tag} element`);
        continue;
      }
      clean(n);
      if (!KEEP.has(tag)) {
        // Unknown or unwanted wrapper (a <button>, <picture>, <o:...>): its content stays.
        for (const c of n.childNodes) {
          (c as { parentNode: ParentNode | null }).parentNode = parent;
          out.push(c);
        }
        continue;
      }
      // Attributes: only the allowed ones; no event handlers, ids or data- beyond the CMS markers.
      const allowed = TAG_ATTRS[tag];
      const handlers = n.attrs.filter((a) => /^on/i.test(a.name)).length;
      if (handlers > 0) count("event handler", handlers);
      n.attrs = n.attrs.filter((a) => GLOBAL_ATTRS.has(a.name) || (allowed?.has(a.name) ?? false));
      let hidden = false;
      const style = attr(n, "style");
      if (style !== undefined) {
        const c = cleanStyle(style);
        if (c.dropped) count("style that loads or runs something");
        if (c.style) setAttr(n, "style", c.style);
        else dropAttr(n, "style");
        hidden = c.hidden;
      }
      if (attr(n, "bgcolor") && !/^#?[0-9a-z]{3,20}$/i.test(attr(n, "bgcolor")!)) dropAttr(n, "bgcolor");
      if (tag === "a") {
        const href = (attr(n, "href") ?? "").trim();
        if (href && !SAFE_LINK.test(href)) {
          count("link that is not https, mail or phone");
          dropAttr(n, "href");
        } else if (href) {
          setAttr(n, "href", href);
          setAttr(n, "target", "_blank");
        } else dropAttr(n, "target");
      }
      if (tag === "img") {
        const w = Number(attr(n, "width"));
        const h = Number(attr(n, "height"));
        const tiny = (Number.isFinite(w) && w > 0 && w <= 2) || (Number.isFinite(h) && h > 0 && h <= 2)
          || /(^|;)\s*(width|height)\s*:\s*[0-2]px/i.test(attr(n, "style") ?? "");
        if (tiny || hidden) { count("tracking pixel"); continue; }
        const src = (attr(n, "src") ?? "").trim();
        const abs = CMS_PICTURE_ABS.exec(src);
        if (CMS_PICTURE.test(src)) {
          // a library picture: kept
        } else if (abs) {
          setAttr(n, "src", abs[1]);
        } else {
          // Outside (or embedded) picture: listed for the library; no address stays in the email.
          if (src && (/^https?:\/\//i.test(src) || /^data:image\//i.test(src)) && !attr(n, "data-cms-asset")) {
            outsideImages.push({ marker: "", url: src.startsWith("data:") ? src : src });
          }
          dropAttr(n, "src");
          (n as Element & { __outside?: string }).__outside = src;
        }
      }
      if (hidden && textOf(n).trim()) { hiddenText += 1; continue; }
      out.push(n);
    }
    parent.childNodes = out;
  };
  clean(root);
  // A pasted email's outer frame goes: the CMS email provides it (see unwrapEmailFrame). Also for a fragment
  // (pasted into a block or edited as code), so a card never sits inside the CMS card at a different width.
  const frame: { background?: string } = {};
  if (unwrapEmailFrame(root, frame)) {
    warnings.push("The email's outer frame (background and centring) was replaced by the layout's own, so every part has the same width.");
  }

  // Pass 2: markers. Existing ones are kept (and reserved); new ones count on from the highest.
  const reserve = (n: Node): void => {
    if (isElement(n)) {
      const e = markerNo(attr(n, "data-cms-edit"), "e");
      if (e !== null) used.edit.add(e);
      const i = markerNo(attr(n, "data-cms-img"), "i");
      if (i !== null) used.img.add(i);
    }
    if ("childNodes" in n) for (const c of (n as ParentNode).childNodes) reserve(c);
  };
  reserve(root);
  const next = (set: Set<number>): number => { let k = 1; while (set.has(k)) k += 1; set.add(k); return k; };
  let outsideIdx = 0;
  const mark = (n: Node, insideArea: boolean): void => {
    if (!isElement(n)) return;
    const tag = n.tagName.toLowerCase();
    if (tag === "img") {
      let m = attr(n, "data-cms-img");
      if (markerNo(m, "i") === null) { m = `i${next(used.img)}`; setAttr(n, "data-cms-img", m); }
      if ((n as Element & { __outside?: string }).__outside !== undefined) {
        const src = (n as Element & { __outside?: string }).__outside!;
        if (src && (/^https?:\/\//i.test(src) || /^data:image\//i.test(src)) && !attr(n, "data-cms-asset")) {
          outsideImages[outsideIdx].marker = m!;
          outsideIdx += 1;
        }
      }
      const da = attr(n, "data-cms-asset");
      if (da !== undefined && !/^\d{1,10}$/.test(da)) dropAttr(n, "data-cms-asset");
      return;
    }
    const ownText = n.childNodes.some((c) => c.nodeName === "#text" && (c as DefaultTreeAdapterMap["textNode"]).value.trim());
    let area = insideArea;
    const existing = attr(n, "data-cms-edit");
    if (insideArea) {
      if (existing !== undefined) dropAttr(n, "data-cms-edit");
    } else if (TEXT_AREAS.has(tag) && ownText) {
      if (markerNo(existing, "e") === null) setAttr(n, "data-cms-edit", `e${next(used.edit)}`);
      area = true;
    } else if (existing !== undefined && !(TEXT_AREAS.has(tag) && ownText)) {
      dropAttr(n, "data-cms-edit");
    }
    for (const c of n.childNodes) mark(c, area);
  };
  for (const c of root.childNodes) mark(c, false);

  const html = serialize(root).trim();
  const css = cleanCss(styles.join("\n"), (what) => count(what));
  if (hiddenText > 0) count("hidden text", hiddenText);
  if (!html.replace(/<[^>]+>/g, "").trim() && !/<img\b/i.test(html)) warnings.push("Nothing visible is left after cleaning.");
  if (Buffer.byteLength(html, "utf8") > MAX_BLOCK_HTML) {
    warnings.push(`The cleaned HTML is ${Math.round(Buffer.byteLength(html, "utf8") / 1024)} KB; an email must stay under about 100 KB in total.`);
  }
  if (css.length > MAX_BLOCK_CSS) warnings.push(`The styles are ${Math.round(css.length / 1024)} KB; only the first ${MAX_BLOCK_CSS / 1024} KB are kept.`);
  if (/\{\{\s*[^}]+\}\}/.test(html)) warnings.push("The HTML has merge fields ({{...}}): only names Salesforce fills, or the template's rep fields, pass the checks.");

  const removed = [...counts.entries()]
    .filter(([, n]) => n > 0)
    .map(([what, n]) => ({ what: label(what, n), count: n }));
  if (hiddenText > 0) {
    warnings.push("Hidden text was removed (often a preheader). Use the template's Preview text field for that.");
  }
  return {
    html,
    css: css.slice(0, MAX_BLOCK_CSS),
    report: { removed, outsideImages: outsideImages.filter((o) => o.marker), warnings },
    look: pastedLook(html, frame.background),
  };
}

/** Put library asset ids on the pictures that were imported (marker -> asset id). */
export function attachImportedAssets(html: string, assets: Map<string, number>): string {
  if (assets.size === 0) return html;
  const root = parseFragment(html);
  const walk = (n: Node): void => {
    if (isElement(n) && n.tagName === "img") {
      const id = assets.get(attr(n, "data-cms-img") ?? "");
      if (id) setAttr(n, "data-cms-asset", String(id));
    }
    if ("childNodes" in n) for (const c of (n as ParentNode).childNodes) walk(c);
  };
  walk(root);
  return serialize(root);
}

/** The pictures of a block: marker, CMS path (or none yet), alt, and the draft asset an import made. */
export function blockPictures(html: string): Array<{ marker: string; src: string | null; alt: string; assetId: number | null }> {
  const out: Array<{ marker: string; src: string | null; alt: string; assetId: number | null }> = [];
  const walk = (n: Node): void => {
    if (isElement(n) && n.tagName === "img") {
      out.push({
        marker: attr(n, "data-cms-img") ?? "",
        src: attr(n, "src") ?? null,
        alt: attr(n, "alt") ?? "",
        assetId: attr(n, "data-cms-asset") ? Number(attr(n, "data-cms-asset")) : null,
      });
    }
    if ("childNodes" in n) for (const c of (n as ParentNode).childNodes) walk(c);
  };
  walk(parseFragment(html));
  return out;
}
