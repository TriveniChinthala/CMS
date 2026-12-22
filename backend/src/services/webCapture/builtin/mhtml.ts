// MHTML (RFC 2557) web archives, as written by Chrome/Edge ("Webpage, Single
// File") and Word ("Single File Web Page"): a multipart/related body whose parts
// are the page, its stylesheets, images and frames. Pure: no I/O.

export interface MhtmlPart {
  /** Lower-case, without parameters, e.g. "text/html". */
  contentType: string;
  charset: string | null;
  /** Content-Location as written (absolute URL from browsers, file:/// from Word). */
  location: string | null;
  /** Content-ID without the angle brackets. */
  contentId: string | null;
  body: Buffer;
}

export interface MhtmlArchive {
  /** The page itself: the part named by the start parameter, else the first text/html part. */
  root: MhtmlPart;
  parts: MhtmlPart[];
}

export class MhtmlParseError extends Error {}

const MAX_PARTS = 5000;

/** URLs of browser-extension resources (Chrome/Edge, Firefox, Safari). */
const EXTENSION_URL = /^\s*(?:chrome|moz|safari-web)-extension:/i;

export function parseMhtml(buf: Buffer): MhtmlArchive {
  // latin1 maps bytes 1:1 to UTF-16 code units, so splitting text never corrupts binary parts.
  const { headers, body } = splitEntity(buf.toString("latin1"));
  const ct = parseContentType(headers.get("content-type") ?? "");
  if (ct.type !== "multipart/related") {
    throw new MhtmlParseError("not a web archive (top-level Content-Type is not multipart/related)");
  }
  const boundary = ct.params.get("boundary");
  if (!boundary) throw new MhtmlParseError("not a web archive (no MIME boundary)");

  const parts: MhtmlPart[] = [];
  // chunks[0] is the preamble; a chunk starting with "--" follows the closing delimiter.
  for (const chunk of body.split(`--${boundary}`).slice(1)) {
    if (chunk.startsWith("--")) break;
    if (parts.length >= MAX_PARTS) throw new MhtmlParseError("web archive has too many parts");
    const { headers: ph, body: raw } = splitEntity(chunk.replace(/^\r?\n/, ""));
    const pct = parseContentType(ph.get("content-type") ?? "text/plain");
    // A browser extension's own files (its UI, its icons) are not part of the page; the capture Chrome loads none, so this is defence only.
    if (EXTENSION_URL.test(ph.get("content-location") ?? "")) continue;
    parts.push({
      contentType: pct.type,
      charset: pct.params.get("charset")?.toLowerCase() ?? null,
      location: ph.get("content-location") || null,
      contentId: ph.get("content-id")?.replace(/^<|>$/g, "") || null,
      body: decode(raw.replace(/\r?\n$/, ""), (ph.get("content-transfer-encoding") ?? "").toLowerCase()),
    });
  }

  const start = ct.params.get("start")?.replace(/^<|>$/g, "");
  const root = (start ? parts.find((p) => p.contentId === start) : undefined)
    ?? parts.find((p) => p.contentType === "text/html");
  if (!root) throw new MhtmlParseError("web archive has no HTML page");
  return { root, parts };
}

/** A part's text in its declared charset (UTF-8 when none, or when the label is unknown). */
export function partText(part: MhtmlPart): string {
  try {
    return new TextDecoder(part.charset ?? "utf-8").decode(part.body);
  } catch {
    return new TextDecoder("utf-8").decode(part.body);
  }
}

function splitEntity(s: string): { headers: Map<string, string>; body: string } {
  const m = /\r?\n\r?\n/.exec(s);
  const head = m ? s.slice(0, m.index) : s;
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return { headers, body: m ? s.slice(m.index + m[0].length) : "" };
}

function parseContentType(v: string): { type: string; params: Map<string, string> } {
  const [type, ...rest] = v.split(";");
  const params = new Map<string, string>();
  for (const p of rest) {
    const i = p.indexOf("=");
    if (i > 0) params.set(p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim().replace(/^"|"$/g, ""));
  }
  return { type: type.trim().toLowerCase(), params };
}

function decode(s: string, cte: string): Buffer {
  if (cte === "base64") return Buffer.from(s.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (cte === "quoted-printable") {
    return Buffer.from(
      s.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
      "latin1",
    );
  }
  return Buffer.from(s, "latin1");
}
