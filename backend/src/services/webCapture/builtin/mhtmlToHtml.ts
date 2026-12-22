import { MhtmlParseError, partText, type MhtmlArchive, type MhtmlPart } from "./mhtml.js";
import { runtimeShim, scriptJson } from "./runtimeShim.js";

// Frames nest pages inside pages; past this depth a frame keeps its original src.
const MAX_FRAME_DEPTH = 3;
// Each reference to a part re-embeds its whole data: URI, so a small archive can
// expand enormously; past this many characters the page is refused.
const MAX_SAVED_CHARS = 150_000_000;
// The clean-up of a page repeats until nothing changes; input that still changes after this many rounds is refused.
export const MAX_CLEANUP_ROUNDS = 8;

const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src data:; script-src 'unsafe-inline'";
// Interactive 3D pages (keepScripts): page script runs, but still reaches nothing outside the file.
const CSP_3D = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline' data:; font-src data:; media-src data: blob:; frame-src data:; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; worker-src data: blob:; connect-src data: blob:";

/** One <script> element of the captured page, as the live DOM had it. */
export interface PageScript {
  /** Its attributes as written (name, value). */
  attrs: Array<[string, string]>;
  /** Its text: the source of an inline script, "" for one with src. */
  text: string;
}

export interface MhtmlToHtmlOptions {
  /** Address of the captured page; written into the provenance header. */
  pageUrl: string;
  savedAt: Date;
  /** Media URL -> data: URI; references not in the map stay as written. */
  media?: Map<string, string>;
  maxChars?: number;
  /**
   * Interactive 3D: the page's scripts run in the saved file. `runtime` (absolute URL -> data: URI) is served to
   * page script by runtimeShim. `scripts` lists the page's <script> elements in document order: Chrome's snapshot
   * keeps none, so the saver reads them from the live page and adds each script file to the archive as a
   * text/javascript part at its URL. Absent = every page script is removed.
   */
  keepScripts?: { runtime: Map<string, string>; scripts?: PageScript[] };
}

/**
 * One self-contained page from a web archive: every packed resource (stylesheets,
 * images, fonts, frames) is inlined as a data: URI, scripts, <base> and link/form
 * targets are removed, and a provenance header and a restrictive CSP are added.
 * References to anything NOT in the archive are left as written; the saved page
 * is only ever served under lib/htmlSandbox.ts HTML_CSP, which blocks them.
 *
 * ponytail: regex rewriting, not a DOM parser. A missed reference only costs a
 * missing image in a sandboxed snapshot; use parse5 if real pages show gaps.
 */
export function mhtmlToHtml(archive: MhtmlArchive, opts: MhtmlToHtmlOptions): string {
  const maxChars = opts.maxChars ?? MAX_SAVED_CHARS;
  let emitted = 0;
  const byKey = new Map<string, MhtmlPart>();
  for (const p of archive.parts) {
    if (p.location) byKey.set(withoutHash(p.location), p);
    if (p.contentId) byKey.set(`cid:${p.contentId}`, p);
  }
  const memo = new Map<MhtmlPart, string>();
  // Documents this function built (data: URIs, srcdoc values). The clean-up passes keep only these in frame contexts:
  // a frame document or srcdoc that is not in here formed after the first pass and was never sanitized.
  const trusted = new Set<string>();
  // Parts being rewritten right now; a stylesheet or frame that reaches itself keeps its original reference.
  const inProgress = new Set<MhtmlPart>();

  const find = (ref: string, base: string | null): MhtmlPart | undefined => {
    const r = ref.trim().replace(/&amp;/g, "&");
    if (!r || r.startsWith("data:")) return undefined;
    if (/^cid:/i.test(r)) return byKey.get(`cid:${r.slice(4)}`);
    try {
      return byKey.get(withoutHash(new URL(r, base ?? undefined).href)) ?? byKey.get(withoutHash(r));
    } catch {
      return byKey.get(withoutHash(r));
    }
  };

  const mediaOf = (ref: string, base: string | null): string | undefined => {
    const r = ref.trim().replace(/&amp;/g, "&");
    try {
      const abs = new URL(r, base ?? undefined).href;
      return opts.media!.get(abs) ?? opts.media!.get(withoutHash(abs)) ?? opts.media!.get(r) ?? opts.media!.get(withoutHash(r));
    } catch {
      return opts.media!.get(r) ?? opts.media!.get(withoutHash(r));
    }
  };

  const dataUriOf = (part: MhtmlPart, depth: number): string => {
    const hit = memo.get(part);
    if (hit) return hit;
    let uri: string;
    inProgress.add(part);
    try {
      if (part.contentType === "text/css") {
        uri = textDataUri("text/css", rewriteCss(partText(part), part.location, depth));
      } else if (isHtmlType(part.contentType)) {
        // XHTML is served as HTML too: the rewrite below understands HTML parsing only, not XML namespaces.
        uri = textDataUri("text/html", rewriteHtml(partText(part), part.location, depth + 1));
        trusted.add(uri);
      } else {
        uri = `data:${part.contentType || "application/octet-stream"};base64,${part.body.toString("base64")}`;
      }
    } finally {
      inProgress.delete(part);
    }
    memo.set(part, uri);
    return uri;
  };

  const spend = (n: number) => {
    emitted += n;
    if (emitted > maxChars) throw new MhtmlParseError("the page is too large to save");
  };

  /** `frame`: the reference is loaded as a document (iframe, frame, object, embed), where only HTML and plain images are safe. */
  const swap = (ref: string, base: string | null, depth: number, frame = false): string => {
    const part = find(ref, base);
    if (!part || part === archive.root || inProgress.has(part)) return ref;
    if (frame && !isHtmlType(part.contentType) && !RASTER_IMAGE.test(part.contentType)) return "about:blank";
    if (isHtmlType(part.contentType) && depth >= MAX_FRAME_DEPTH) return ref;
    const uri = dataUriOf(part, depth);
    spend(uri.length);
    return uri;
  };

  /** A data: URL a page wrote itself, in a frame context: HTML is rewritten like any page, plain images stay, everything else is blank. */
  const dataDocument = (value: string, depth: number): string => {
    const m = /^data:([^,]*),([\s\S]*)$/i.exec(value.replace(/^[\u0000- ]+/, "").replace(/[\t\n\r]/g, ""));
    if (!m) return "about:blank";
    const [mime = "", ...params] = m[1]!.split(";").map((x) => x.trim());
    const type = mime.toLowerCase() || "text/plain";
    if (RASTER_IMAGE.test(type)) return value;
    if (!isHtmlType(type) || depth >= MAX_FRAME_DEPTH) return "about:blank";
    let bytes = percentDecode(m[2]!);
    if (params.some((x) => x.toLowerCase() === "base64")) bytes = Buffer.from(bytes.toString("latin1").replace(/[^A-Za-z0-9+/=_-]/g, ""), "base64");
    const charset = params.map((x) => /^charset\s*=\s*"?([^"]*)"?$/i.exec(x)?.[1]).find(Boolean)?.toLowerCase() ?? null;
    const uri = textDataUri("text/html", rewriteHtml(partText({ contentType: type, charset, location: null, contentId: null, body: bytes }), null, depth + 1));
    spend(uri.length);
    trusted.add(uri);
    return uri;
  };

  /** One URL-valued attribute. `full` is false on the clean-up passes that repeat after the first, so nothing is embedded twice. */
  const fixUrl = (v: string, tag: string, attr: string, base: string | null, depth: number, full: boolean): string => {
    const frame = (attr === "src" && (tag === "iframe" || tag === "frame" || tag === "embed")) || (attr === "data" && tag === "object");
    if (full) {
      if (opts.media?.size && (attr === "src" || attr === "poster") && (tag === "video" || tag === "audio" || tag === "source")) {
        const uri = mediaOf(v, base);
        if (uri) {
          spend(uri.length);
          return uri;
        }
      }
      if (SWAP_ATTRS.has(attr) || (attr === "href" && tag === "link")) {
        const s = swap(v, base, depth, frame);
        if (s !== v) return s;
      }
    }
    const scheme = schemeOf(v);
    if (scheme === "data") {
      if (!frame) return v;
      // After the first pass a frame document is only kept if this function wrote it (or it is a plain image).
      if (full) return dataDocument(v, depth);
      return trusted.has(v) || RASTER_DATA.test(v.replace(/^[\u0000-\u0020]+/, "")) ? v : "about:blank";
    }
    if (scheme === null || ALLOWED_SCHEMES.has(scheme)) return v;
    return frame ? "about:blank" : "#";
  };

  /** Everything about one tag that can run script, navigate the frame or fetch from outside. null = leave the tag as written. */
  const cleanTag = (h: string, tag: Tag, at: number, base: string | null, depth: number, full: boolean): string | null => {
    const { name, attrs } = tag;
    const edits: Array<[number, number, string]> = [];
    const value = (a: Attr) => decodeEntities(h.slice(a.vs, a.ve));
    const set = (a: Attr, v: string) => edits.push(a.quoted ? [a.vs - 1, a.ve + 1, `"${encodeAttr(v)}"`] : [a.vs, a.ve, `"${encodeAttr(v)}"`]);
    const drop = (a: Attr) => edits.push([a.from, a.end, ""]);
    const unknownEntity = (a: Attr) => hasUnknownEntity(h.slice(a.vs, a.ve));
    const frameAttr = (an: string) => (an === "src" && (name === "iframe" || name === "frame" || name === "embed")) || (an === "data" && name === "object");

    if (name === "meta") {
      const equiv = attrs.filter((a) => a.name === "http-equiv").map((a) => value(a).trim().toLowerCase());
      if (equiv.some((e) => e.startsWith("refresh"))) return "";
      // The page was decoded from its own charset and is written as UTF-8, so a declared legacy charset would garble it.
      const typed = equiv.includes("content-type");
      for (const a of attrs) {
        if (typed ? a.name === "content" : a.name === "charset") {
          const v = value(a);
          const fixed = typed ? v.replace(/charset\s*=\s*[^\s"';>]*/gi, "charset=utf-8") : "utf-8";
          if (typed ? fixed !== v : v.trim().toLowerCase() !== "utf-8") set(a, fixed);
        }
      }
    } else if (name === "link") {
      const rel = attrs.find((a) => a.name === "rel");
      if (rel && /\b(?:preconnect|dns-prefetch|prefetch|preload|prerender|modulepreload)\b/i.test(value(rel))) return "";
    }
    const targetAttr = name === "a" || name === "area" || name === "form" ? "target" : name === "button" || name === "input" ? "formtarget" : null;
    const smil = name === "animate" || name === "set" || name === "animatetransform" || name === "animatemotion";

    for (const a of attrs) {
      const an = a.name;
      if (/^on[a-z]+$/.test(an) || an === targetAttr) {
        // A link's or form's own target (even _self or a frame name) would navigate the frame.
        drop(a);
      } else if (an === "srcdoc") {
        if (unknownEntity(a)) {
          drop(a);
        } else if (!full) {
          // A srcdoc that formed after the first pass was never sanitized. A trusted one is written back re-encoded,
          // so the browser reads exactly the string that was trusted, whatever entities the page spelled it with.
          if (trusted.has(value(a))) set(a, value(a));
          else drop(a);
        } else if (depth >= MAX_FRAME_DEPTH) {
          drop(a);
        } else {
          const doc = rewriteHtml(value(a), base, depth + 1);
          spend(doc.length);
          trusted.add(doc);
          set(a, doc);
        }
      } else if (an === "srcset") {
        if (unknownEntity(a)) { drop(a); continue; }
        const v = value(a);
        let changed = false;
        const list = parseSrcset(v).map((c) => {
          const u = fixUrl(c.url, name, "srcset", base, depth, full);
          if (u !== c.url) changed = true;
          return c.descriptor ? `${u} ${c.descriptor}` : u;
        });
        if (changed) set(a, list.join(", "));
      } else if (an === "ping") {
        if (unknownEntity(a)) { set(a, "#"); continue; }
        const v = value(a);
        const fixed = v.split(/\s+/).map((u) => fixUrl(u, name, an, base, depth, false)).join(" ");
        if (fixed !== v) set(a, fixed);
      } else if (URL_ATTRS.has(an)) {
        if (unknownEntity(a)) { set(a, frameAttr(an) ? "about:blank" : "#"); continue; }
        const v = value(a);
        const fixed = fixUrl(v, name, an, base, depth, full);
        // A kept frame document is always written back re-encoded: the browser must read the string that was checked.
        if (fixed !== v || (frameAttr(an) && schemeOf(fixed) === "data")) set(a, fixed);
      } else if (smil && /^(?:values|to|from|by)$/.test(an) && (unknownEntity(a) || /(?:java|vb)script:/i.test(value(a).replace(/[\u0000- ]/g, "")))) {
        set(a, "#");
      }
    }
    if (!edits.length) return null;
    let out = "";
    let from = at;
    for (const [s, e, text] of edits) {
      out += h.slice(from, s) + text;
      from = e;
    }
    return out + h.slice(from, tag.end);
  };

  function rewriteCss(css: string, base: string | null, depth: number): string {
    return css
      .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, _q, ref: string) => {
        const u = swap(ref, base, depth);
        return u === ref ? m : `@import url(${u})`;
      })
      // "(" is excluded so a run of unclosed url( cannot make every start rescan to the end;
      // the unquoted form also excludes whitespace so the trailing \s* cannot share characters with it, and
      // (?=(\s*))\1 emulates an atomic group so leading whitespace is consumed once and never given back.
      .replace(/url\((?=(\s*))\1(?:(['"])([^'"]*)\2|([^'"()\s]*))\s*\)/gi, (m, _ws, _q, quoted: string | undefined, bare: string | undefined) => {
        const ref = quoted ?? bare ?? "";
        const u = swap(ref, base, depth);
        return u === ref ? m : `url(${u})`;
      });
  }

  function rewriteHtml(html: string, base: string | null, depth: number): string {
    // Every tag pattern runs to end of input when its closer is missing (a truncated
    // save), so no match attempt fails and restarts: each pass stays linear.
    // Removal repeats until stable, so a script split by a nested one (<scr<script></script>ipt>) cannot reassemble.
    const strip = (h: string) => {
      let prev: string;
      do {
        prev = h;
        h = h.replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, "").replace(/<base\b[^>]*>?/gi, "");
      } while (h !== prev);
      return h;
    };
    let out = dropExtensionTemplates(strip(html)); // after script removal, so a "<template" inside a script cannot unbalance it
    // Chrome writes shadow roots into an MHTML as <template shadowmode>, which only works inside an MHTML; HTML wants shadowrootmode.
    out = out.replace(/<template\b(?:[^>"']|"[^"]*"|'[^']*')*>?/gi, (tag) =>
      tag.replace(/("[^"]*"|'[^']*')|(\s)shadowmode(?=\s*=)/gi, (m, quoted?: string, ws?: string) => (quoted ? m : `${ws}shadowrootmode`)));
    out = out.replace(/(<style\b[^>]*>?)([\s\S]*?)(<\/style\s*>|$)/gi,
      (_m, open: string, css: string, close: string) => open + rewriteCss(css, base, depth) + close);
    out = out.replace(/(\sstyle\s*=\s*)(["'])(.*?)\2/gi, (m, pre: string, q: string, css: string) => {
      if (!/url\(/i.test(css)) return m;
      // In a double-quoted attribute &quot; cannot appear literally, so it is a stand-in for a CSS quote.
      return pre + q + rewriteCss(q === '"' ? css.replace(/&quot;/g, "'") : css, base, depth) + q;
    });
    // One tag at a time so visible text is never touched. Parsed the way a browser does, since a regex that
    // disagrees with the browser about where a tag ends can hide a live tag inside another one's quoted value.
    // A browser parses raw-text elements (<textarea>, <title>, <style>, ...) and comments differently from
    // markup, and SVG/MathML contents differently again, so the page is cleaned under both readings.
    // Removals can glue text into a new attribute, or (a meta refresh or link preload read as markup inside <style>,
    // <xmp>, ...) into a new <script> or <base>, so script removal and the clean-up repeat until nothing changes:
    // the output is a fixed point, which a second run leaves as it is.
    // ponytail: no CDATA or foreign-content state; parse5 would close that if a real page needs it.
    const pass = (h: string, rawAware: boolean, full: boolean) =>
      rewriteTags(h, rawAware, (src, tag, at) => cleanTag(src, tag, at, base, depth, full));
    out = pass(pass(out, false, true), true, true);
    for (let round = 0; ; round++) {
      const next = pass(pass(strip(out), false, false), true, false);
      if (next === out) break;
      if (round >= MAX_CLEANUP_ROUNDS) throw new MhtmlParseError("the page could not be cleaned");
      out = next;
    }
    return out;
  }

  const text = partText(archive.root);
  const doctype = readDoctype(text);
  const rest = rewriteHtml(doctype ? text.slice(doctype.end) : text, archive.root.location ?? opts.pageUrl, 0);
  const kept = opts.keepScripts ? keptScripts(opts.keepScripts, archive.root.location ?? opts.pageUrl) : null;
  let page = rest;
  if (kept) {
    spend(kept.head.length + kept.tail.length);
    // Before the page's last </body>, where addViewerHelper puts its script too, so the helper still finds the page's own.
    const end = page.toLowerCase().lastIndexOf("</body>");
    page = end === -1 ? page + kept.tail : page.slice(0, end) + kept.tail + page.slice(end);
  }
  const url = opts.pageUrl.replace(/[\s>]/g, (c) => encodeURIComponent(c)); // a ">" or whitespace would end the comment or the field
  // The page's own doctype kind is kept (it decides quirks or standards rendering), rebuilt so it cannot swallow the header.
  return `${doctypeText(doctype)}\n<!--\n Page saved by Sciagen CMS\n url: ${url}\n saved date: ${opts.savedAt.toISOString()}\n-->\n`
    // The CSP (and on a 3D page the shim and import map) come before all of the page's markup, which the parser puts
    // into the head it implies. Searching the page for its <head> could land inside a comment or an attribute value.
    + `<meta http-equiv="content-security-policy" content="${kept ? CSP_3D : CSP}">${kept?.head ?? ""}${page}`;

  /**
   * The runtime shim and one import map (head), and the page's scripts rebuilt from `keep.scripts` (tail). Built
   * here, after the clean-up and from the script list alone, so the page's markup is cleaned exactly as on any other
   * page. Each script becomes a data: URI; every module file is in the import map under its URL, with its relative
   * import specifiers made absolute so the map resolves them.
   */
  function keptScripts(keep: NonNullable<MhtmlToHtmlOptions["keepScripts"]>, base: string): { head: string; tail: string } {
    const jsParts = archive.parts.filter((p) => p.location && JS_TYPE.test(p.contentType));
    const jsPart = (ref: string) => {
      const p = find(ref, base);
      return p && JS_TYPE.test(p.contentType) ? p : undefined;
    };
    const jsUri = new Map<MhtmlPart, string>();
    const uriOf = (p: MhtmlPart) => {
      let u = jsUri.get(p);
      if (!u) jsUri.set(p, (u = textDataUri("text/javascript", rewriteImports(partText(p), p.location!))));
      return u;
    };
    const inlineUri = (text: string) => textDataUri("text/javascript", rewriteImports(text, base));
    const classic = new Set<MhtmlPart>();
    const pageMaps: string[] = [];
    let tail = "";
    for (const s of keep.scripts ?? []) {
      const attr = (n: string) => s.attrs.find(([k]) => k.toLowerCase() === n)?.[1];
      const type = (attr("type") ?? "").trim().toLowerCase();
      const src = attr("src");
      const own = s.attrs.filter(([k]) => KEPT_SCRIPT_ATTRS.test(k))
        .map(([k, v]) => ` ${k.toLowerCase()}="${encodeAttr(v)}"`).join("");
      const p = src === undefined ? undefined : jsPart(src);
      if (type === "importmap") {
        pageMaps.push(s.text);
      } else if (type === "" || JS_TYPE.test(type)) {
        if (attr("nomodule") !== undefined || (src !== undefined && !p)) continue; // a file not saved would fail offline anyway
        if (p) classic.add(p);
        tail += `<script${own} src="${p ? uriOf(p) : inlineUri(s.text)}"></script>`;
      } else if (type === "module") {
        if (src !== undefined && !p) continue;
        // An entry module is imported through the map, so a module that imports it too shares the one instance.
        tail += p ? `<script type="module"${own}>import ${scriptJson(p.location)};</script>` : `<script type="module"${own} src="${inlineUri(s.text)}"></script>`;
      } else if (src === undefined && type !== "speculationrules") {
        // A data block (shader source, JSON) that page script reads by id.
        // ponytail: "</script" and "<!--" in it gain a backslash; they could not stay inside a script element as written.
        tail += `<script type="${encodeAttr(type)}"${own}>${s.text.replace(/<(\/script|!--)/gi, "<\\$1")}</script>`;
      }
    }
    const imports: Record<string, string> = {};
    for (const p of jsParts) if (!classic.has(p)) imports[p.location!] = uriOf(p);
    // The page's own import map, resolved against the page; a prefix entry ("three/addons/") is spelled out per saved file.
    // ponytail: its "scopes" are dropped; they match module URLs, which are data: URIs here.
    for (const text of pageMaps) {
      let map: { imports?: Record<string, unknown> } | null;
      try {
        map = JSON.parse(text);
      } catch {
        continue;
      }
      for (const [k, v] of Object.entries(map?.imports ?? {})) {
        if (typeof v !== "string") continue;
        let key = k;
        let target: string;
        try {
          if (/^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(k)) key = new URL(k, base).href;
          target = new URL(v, base).href;
        } catch {
          continue;
        }
        if (key.endsWith("/") && target.endsWith("/")) {
          for (const f of jsParts) if (f.location!.startsWith(target)) imports[key + f.location!.slice(target.length)] = uriOf(f);
        } else {
          const f = jsPart(target);
          imports[key] = f ? uriOf(f) : target;
        }
      }
    }
    return { head: runtimeShim(opts.pageUrl, keep.runtime) + `<script type="importmap">${scriptJson({ imports })}</script>`, tail };
  }
}

/**
 * Relative and root-relative specifiers of static imports, re-exports and import("...") made absolute against `base`,
 * and import.meta.url replaced by `base`: a module's own URL is its data: URI here, which nothing resolves against
 * (three.js's DRACOLoader finds its wasm with new URL("../libs/...", import.meta.url)).
 */
function rewriteImports(code: string, base: string): string {
  return code.replace(/\bimport\.meta\.url\b/g, JSON.stringify(base)).replace(/(\bimport\s*\(\s*|\bimport\s*|\bfrom\s*)(["'])(\.{0,2}\/[^"'\n]*)\2/g, (m, pre: string, _q, spec: string) => {
    try {
      return pre + JSON.stringify(new URL(spec, base).href);
    } catch {
      return m;
    }
  });
}

// JavaScript MIME types a script element runs as a classic script.
const JS_TYPE = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript))$/;
// The only attributes a rebuilt script keeps (page script finds data blocks by them); src and type are written anew.
const KEPT_SCRIPT_ATTRS = /^(?:id|class|title|data-[a-z0-9_.:-]*)$/i;

/**
 * Remove declarative shadow roots (<template shadowrootmode|shadowroot|shadowmode>) that reference an extension URL:
 * an extension's UI (e.g. a sidebar) that a browser with an extension serialized with the page. Only
 * outermost templates are checked, so the scan stays linear; an unclosed one is left as is. So a page's own shadow
 * root that contains an injected extension shadow root is removed whole: accepted, privacy over fidelity.
 */
function dropExtensionTemplates(html: string): string {
  let out = "";
  let kept = 0;
  let depth = 0;
  let start = 0;
  let shadow = false;
  for (const m of html.matchAll(/<(\/?)template\b[^>]*>?/gi)) {
    if (!m[1]) {
      if (depth++ === 0) { start = m.index; shadow = /\sshadow(?:root)?(?:mode)?\s*=/i.test(m[0]); }
    } else if (depth > 0 && --depth === 0 && shadow && /(?:chrome|moz|safari-web)-extension:\/\//i.test(html.slice(start, m.index))) {
      out += html.slice(kept, start);
      kept = m.index + m[0].length;
    }
  }
  return kept ? out + html.slice(kept) : html;
}

function withoutHash(u: string): string {
  const i = u.indexOf("#");
  return i === -1 ? u : u.slice(0, i);
}

function textDataUri(type: string, text: string): string {
  return `data:${type};charset=utf-8;base64,${Buffer.from(text, "utf8").toString("base64")}`;
}

// Schemes a saved page may link to or load; anything else (javascript:, vbscript:, ...) is replaced.
const ALLOWED_SCHEMES = new Set(["http", "https", "mailto", "tel", "data"]);
// Attributes that hold a URL (srcset and ping hold lists of them).
const URL_ATTRS = new Set([
  "href", "src", "action", "formaction", "xlink:href", "data", "poster", "background", "cite", "ping", "lowsrc", "longdesc",
  "manifest", "icon", "dynsrc", "codebase",
]);
// The ones that can name a packed resource.
const SWAP_ATTRS = new Set(["src", "poster", "background", "data", "srcset"]);
// Images that cannot carry script; SVG is excluded on purpose.
const RASTER_DATA = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon)[;,]/i;
const RASTER_IMAGE = /^image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/i;
// Elements whose content a browser reads as text, not markup.
const RAW_TEXT = new Set(["style", "title", "textarea", "xmp", "noembed", "noframes", "iframe", "noscript", "script", "plaintext"]);

const isHtmlType = (t: string) => t === "text/html" || t === "application/xhtml+xml";

/** "javascript", "https", ... or null for a relative URL. A scheme hidden behind an entity this file cannot decode comes back as "?". */
function schemeOf(url: string): string | null {
  // A browser ignores control characters and spaces around and tabs/newlines inside a URL; ignoring all of them here is stricter.
  const m = /^([^:/?#]*)([:/?#]|$)/.exec(url.replace(/[\u0000- ]/g, ""));
  if (!m || m[2] !== ":" || !m[1]) return null;
  if (m[1].includes("&")) return "?";
  return /^[a-z][a-z0-9+.-]*$/i.test(m[1]) ? m[1].toLowerCase() : null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", Tab: "\t", NewLine: "\n", nbsp: " ", lpar: "(", rpar: ")",
  sol: "/", bsol: "\\", num: "#", period: ".", comma: ",", semi: ";", equals: "=", quest: "?", excl: "!", commat: "@",
  lsqb: "[", rsqb: "]", lbrack: "[", rbrack: "]", lcub: "{", rcub: "}", percnt: "%", plus: "+", dollar: "$", ast: "*", grave: "`",
};
Object.assign(NAMED_ENTITIES, { AMP: "&", LT: "<", GT: ">", QUOT: '"' });
const LEGACY_ENTITIES = new Set(["amp", "lt", "gt", "quot", "nbsp", "AMP", "LT", "GT", "QUOT"]);

/**
 * A named reference (`&name;`) that decodeEntities does not know. A browser knows about 2000 of them, so the value
 * cannot be read reliably and is treated as unsafe wherever it decides something. Without the semicolon only the
 * legacy names decode (all in the table, none of the others yields a markup, URL or quote character), so a bare
 * "&" in a query string is fine.
 */
function hasUnknownEntity(raw: string): boolean {
  if (!raw.includes("&")) return false;
  for (const m of raw.matchAll(/&([A-Za-z][A-Za-z0-9]*);/g)) if (NAMED_ENTITIES[m[1]!] === undefined) return true;
  return false;
}

/** Character references in an attribute value, the ones that matter for markup and URLs; unknown names stay as written. */
function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([A-Za-z][A-Za-z0-9]*)(;?))/g, (m, dec: string | undefined, hex: string | undefined, name: string | undefined, semi: string | undefined, offset: number, whole: string) => {
    if (name !== undefined) {
      const text = NAMED_ENTITIES[name];
      // Without the semicolon only the legacy names count, and not before "=" (in an attribute value).
      if (text === undefined || (!semi && (!LEGACY_ENTITIES.has(name) || whole[offset + m.length] === "="))) return m;
      return text;
    }
    const cp = parseInt(dec ?? hex!, dec !== undefined ? 10 : 16);
    return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "�" : String.fromCodePoint(cp);
  });
}

const encodeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Bytes of a URL payload with %XX sequences decoded (the text itself is taken as UTF-8). */
function percentDecode(s: string): Buffer {
  const src = Buffer.from(s, "utf8");
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === 0x25 && i + 2 < src.length && /^[0-9a-f]{2}$/i.test(String.fromCharCode(src[i + 1]!, src[i + 2]!))) {
      out.push(parseInt(String.fromCharCode(src[i + 1]!, src[i + 2]!), 16));
      i += 2;
    } else {
      out.push(src[i]!);
    }
  }
  return Buffer.from(out);
}

/** srcset candidates (WHATWG parsing: a URL may itself contain commas, e.g. a data: URL). */
function parseSrcset(v: string): Array<{ url: string; descriptor: string }> {
  const out: Array<{ url: string; descriptor: string }> = [];
  const n = v.length;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(v[i]!) || v[i] === ",")) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !isSpace(v[i]!)) i++;
    let url = v.slice(start, i);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      const d = i;
      let paren = 0;
      for (; i < n; i++) {
        const c = v[i];
        if (c === "(") paren++;
        else if (c === ")" && paren > 0) paren--;
        else if (c === "," && paren === 0) break;
      }
      descriptor = v.slice(d, i).trim();
    }
    if (url) out.push({ url, descriptor });
  }
  return out;
}

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\f" || c === "\r";

interface Attr {
  /** Lower-case name. */
  name: string;
  /** Start of the whitespace and slashes before the name (the range removed together with the attribute). */
  from: number;
  /** End of the attribute including its value. */
  end: number;
  /** Value text, without quotes. */
  vs: number;
  ve: number;
  quoted: boolean;
}
interface Tag { name: string; attrs: Attr[]; end: number }

/** The start tag at `at` ("<" + letter), tokenized the way a browser does: quotes only open after "=", "/" and spaces separate attributes. */
function readTag(h: string, at: number): Tag {
  const n = h.length;
  let p = at + 1;
  while (p < n && !isSpace(h[p]!) && h[p] !== "/" && h[p] !== ">") p++;
  const name = h.slice(at + 1, p).toLowerCase();
  const attrs: Attr[] = [];
  for (;;) {
    const from = p;
    while (p < n && (isSpace(h[p]!) || h[p] === "/")) p++;
    if (p >= n) return { name, attrs, end: n };
    if (h[p] === ">") return { name, attrs, end: p + 1 };
    const nameStart = p++; // the first character belongs to the name even when it is "="
    while (p < n && !isSpace(h[p]!) && h[p] !== "/" && h[p] !== ">" && h[p] !== "=") p++;
    const a: Attr = { name: h.slice(nameStart, p).toLowerCase(), from, end: p, vs: p, ve: p, quoted: false };
    let q = p;
    while (q < n && isSpace(h[q]!)) q++;
    if (h[q] === "=") {
      q++;
      while (q < n && isSpace(h[q]!)) q++;
      const c = h[q];
      if (c === '"' || c === "'") {
        const close = h.indexOf(c, q + 1);
        a.vs = q + 1;
        a.ve = close < 0 ? n : close;
        a.quoted = true;
        p = close < 0 ? n : close + 1;
      } else {
        a.vs = q;
        while (q < n && !isSpace(h[q]!) && h[q] !== ">") q++;
        a.ve = q;
        p = q;
      }
      a.end = p;
    }
    attrs.push(a);
  }
}

const rawEnd = new Map<string, RegExp>();

/**
 * Calls `fn` for every start tag and splices in what it returns (null = keep as written). With `rawAware`, the
 * content of raw-text elements and comments is skipped as a browser does. Single left-to-right scan: linear.
 */
function rewriteTags(h: string, rawAware: boolean, fn: (h: string, tag: Tag, at: number) => string | null): string {
  const n = h.length;
  const out: string[] = [];
  let copied = 0;
  let i = 0;
  let bang = -2; // cached position of the next "--!>", -1 = none left
  while (i < n) {
    const lt = h.indexOf("<", i);
    if (lt < 0) break;
    const c = h.charCodeAt(lt + 1);
    if (rawAware && h.startsWith("<!--", lt)) {
      if (h.startsWith("<!-->", lt)) { i = lt + 5; continue; }
      if (h.startsWith("<!--->", lt)) { i = lt + 6; continue; }
      const dash = h.indexOf("-->", lt + 4);
      if (bang !== -1 && bang < lt + 4) bang = h.indexOf("--!>", lt + 4);
      i = n;
      if (dash >= 0) i = dash + 3;
      if (bang >= 0 && bang + 4 < i) i = bang + 4;
      continue;
    }
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) { i = lt + 1; continue; }
    const tag = readTag(h, lt);
    const replacement = fn(h, tag, lt);
    if (replacement !== null) {
      out.push(h.slice(copied, lt), replacement);
      copied = tag.end;
    }
    i = tag.end;
    if (rawAware && RAW_TEXT.has(tag.name)) {
      if (tag.name === "plaintext") break;
      let re = rawEnd.get(tag.name);
      if (!re) rawEnd.set(tag.name, (re = new RegExp(`</${tag.name}(?=[\\s/>])`, "gi")));
      re.lastIndex = i;
      const close = re.exec(h);
      if (!close) break;
      i = close.index;
    }
  }
  if (!out.length) return h;
  out.push(h.slice(copied));
  return out.join("");
}

/**
 * The doctype at the start of a page, as its name and public/system identifiers (a ">" inside a quoted identifier
 * belongs to it), and where it ends. null when there is none or it never closes.
 */
function readDoctype(page: string): { name: string; pub?: string; sys?: string; end: number } | null {
  const start = /^\s*<!doctype(?![^\s>])/i.exec(page);
  if (!start) return null;
  let p = start[0].length;
  const skip = () => { while (p < page.length && isSpace(page[p]!)) p++; };
  const quoted = (): string | null => {
    const q = page[p];
    if (q !== '"' && q !== "'") return null;
    const close = page.indexOf(q, p + 1);
    if (close < 0) return null;
    const text = page.slice(p + 1, close);
    p = close + 1;
    return text;
  };
  skip();
  const nameStart = p;
  while (p < page.length && !isSpace(page[p]!) && page[p] !== ">") p++;
  const name = page.slice(nameStart, p).replace(/[^A-Za-z0-9:._-]/g, "") || "html";
  skip();
  let pub: string | undefined;
  let sys: string | undefined;
  const keyword = /^(public|system)(?![^\s"'>])/i.exec(page.slice(p, p + 8));
  if (keyword) {
    p += keyword[0].length;
    skip();
    if (keyword[1]!.toLowerCase() === "public") {
      const id = quoted();
      if (id === null) return null;
      pub = id;
      skip();
    }
    const id = quoted();
    if (id !== null) sys = id;
    else if (keyword[1]!.toLowerCase() === "system") return null;
    skip();
  }
  if (page[p] !== ">") return null;
  return { name, pub, sys, end: p + 1 };
}

/** The doctype again from its parts: same kind (so the same rendering mode), but nothing in an identifier can end it early. */
function doctypeText(d: { name: string; pub?: string; sys?: string } | null): string {
  if (!d) return "<!DOCTYPE html>";
  const id = (s: string) => `"${s.replace(/[>"']/g, "")}"`;
  return `<!DOCTYPE ${d.name}${d.pub !== undefined ? ` PUBLIC ${id(d.pub)}${d.sys !== undefined ? ` ${id(d.sys)}` : ""}` : d.sys !== undefined ? ` SYSTEM ${id(d.sys)}` : ""}>`;
}
