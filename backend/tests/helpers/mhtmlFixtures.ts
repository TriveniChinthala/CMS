// Web archives (MHTML) for the web capture tests, shaped like what Chrome/Edge
// (Save page as… Webpage, Single File) and Word (Single File Web Page) write.

export const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
export const BLINK_BOUNDARY = "----MultipartBoundary--abc123----";

/** Quoted-printable with 76-column soft line breaks (RFC 2045). */
export function toQuotedPrintable(bytes: Buffer): string {
  let out = "";
  let col = 0;
  for (const byte of bytes) {
    const ch = byte === 0x3d || byte < 32 || byte > 126
      ? `=${byte.toString(16).toUpperCase().padStart(2, "0")}`
      : String.fromCharCode(byte);
    if (col + ch.length > 75) { out += "=\r\n"; col = 0; }
    out += ch;
    col += ch.length;
  }
  return out;
}

export interface ExtraPart { headers: string[]; body: string }

export function blinkMhtml(opts: { title?: string; bodyHtml?: string; extraParts?: ExtraPart[] } = {}): Buffer {
  const b = BLINK_BOUNDARY;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${opts.title ?? "Glycomet® launch"}</title>`
    + `<link rel="stylesheet" href="https://example.com/site.css">`
    + `<script>document.title='pwned'</script></head><body>`
    + (opts.bodyHtml ?? `<h1>Glycomet reduces HbA1c</h1><img src="https://example.com/logo.png" alt="logo">`)
    + `</body></html>`;
  const part = (headers: string[], body: string) => [`--${b}`, ...headers, "", body];
  return Buffer.from([
    "From: <Saved by Blink>",
    "Snapshot-Content-Location: https://example.com/",
    "Subject: Glycomet launch",
    "MIME-Version: 1.0",
    "Content-Type: multipart/related;",
    "\ttype=\"text/html\";",
    `\tboundary="${b}"`,
    "",
    "",
    ...part([
      "Content-Type: text/html",
      "Content-ID: <frame-1@mhtml.blink>",
      "Content-Transfer-Encoding: quoted-printable",
      "Content-Location: https://example.com/",
    ], toQuotedPrintable(Buffer.from(html, "utf8"))),
    ...part([
      "Content-Type: text/css",
      "Content-Transfer-Encoding: quoted-printable",
      "Content-Location: https://example.com/site.css",
    ], `h1 { color: rgb(200, 0, 0); background: url("bg.png"); }`),
    ...part([
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      "Content-Location: https://example.com/logo.png",
    ], PNG_1PX.toString("base64")),
    ...part([
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      "Content-Location: https://example.com/bg.png",
    ], PNG_1PX.toString("base64")),
    ...(opts.extraParts ?? []).flatMap((p) => part(p.headers, p.body)),
    `--${b}--`,
    "",
  ].join("\r\n"), "latin1");
}

export function wordMht(): Buffer {
  const b = "----=_NextPart_01DB1234.ABCDEF00";
  const html = `<html><head><meta http-equiv=Content-Type content="text/html; charset=windows-1252"></head>`
    + `<body><p>Café claim text</p><img src="leaflet_files/image001.png"></body></html>`;
  return Buffer.from([
    "MIME-Version: 1.0",
    `Content-Type: multipart/related; boundary="${b}"`,
    "",
    "This document is a Single File Web Page, also known as a Web Archive file.",
    "",
    `--${b}`,
    "Content-Location: file:///C:/Users/me/leaflet.htm",
    "Content-Transfer-Encoding: quoted-printable",
    `Content-Type: text/html; charset="windows-1252"`,
    "",
    toQuotedPrintable(Buffer.from(html, "latin1")),
    `--${b}`,
    "Content-Location: file:///C:/Users/me/leaflet_files/image001.png",
    "Content-Transfer-Encoding: base64",
    "Content-Type: image/png",
    "",
    PNG_1PX.toString("base64"),
    `--${b}--`,
    "",
  ].join("\r\n"), "latin1");
}
