/**
 * The fonts an email design can use. Each is an email-safe stack: the named font where the reader has it, then
 * close fallbacks, so Outlook, Gmail and phones all show readable text. Single quotes only: the stack goes
 * inside style="..." and the wire format turns a double quote into &quot;.
 * Mirrored for the builder in frontend/src/components/email-builder/design-types.ts (FONT_LABEL, FONT_STACK).
 */
export const EMAIL_FONTS = {
  // Unquoted, exactly as designs have always compiled (frozen emails and reference outputs stay byte-identical).
  gothic: { label: "Century Gothic", stack: "Century Gothic,Gotham,Arial,Helvetica,sans-serif" },
  arial: { label: "Arial", stack: "Arial,Helvetica,sans-serif" },
  helvetica: { label: "Helvetica", stack: "'Helvetica Neue',Helvetica,Arial,sans-serif" },
  verdana: { label: "Verdana", stack: "Verdana,Geneva,sans-serif" },
  tahoma: { label: "Tahoma", stack: "Tahoma,Geneva,Verdana,sans-serif" },
  trebuchet: { label: "Trebuchet MS", stack: "'Trebuchet MS','Lucida Grande',Arial,sans-serif" },
  segoe: { label: "Segoe UI", stack: "'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif" },
  calibri: { label: "Calibri", stack: "Calibri,Carlito,Arial,sans-serif" },
  lucida: { label: "Lucida Sans", stack: "'Lucida Sans Unicode','Lucida Grande',Arial,sans-serif" },
  georgia: { label: "Georgia", stack: "Georgia,'Times New Roman',serif" },
  times: { label: "Times New Roman", stack: "'Times New Roman',Times,serif" },
  palatino: { label: "Palatino", stack: "'Palatino Linotype','Book Antiqua',Palatino,serif" },
  garamond: { label: "Garamond", stack: "Garamond,'EB Garamond',Georgia,serif" },
  courier: { label: "Courier New", stack: "'Courier New',Courier,monospace" },
} as const;

export type EmailFont = keyof typeof EMAIL_FONTS;

export const isEmailFont = (v: unknown): v is EmailFont => typeof v === "string" && Object.prototype.hasOwnProperty.call(EMAIL_FONTS, v);

/** The closest email font for a CSS font-family value (a pasted email's), by its first family it knows. */
export function emailFontFor(family: string): EmailFont | undefined {
  const names = family.toLowerCase().split(",").map((n) => n.trim().replace(/^['"]|['"]$/g, ""));
  const known: Array<[RegExp, EmailFont]> = [
    [/century gothic|gotham/, "gothic"], [/^arial/, "arial"], [/helvetica/, "helvetica"], [/verdana/, "verdana"],
    [/tahoma/, "tahoma"], [/trebuchet/, "trebuchet"], [/segoe|roboto|system-ui|-apple-system/, "segoe"],
    [/calibri|carlito/, "calibri"], [/lucida/, "lucida"], [/georgia/, "georgia"], [/times/, "times"],
    [/palatino|book antiqua/, "palatino"], [/garamond/, "garamond"], [/courier|monospace/, "courier"],
    [/^sans-serif$/, "arial"], [/^serif$/, "georgia"],
  ];
  for (const n of names) for (const [re, font] of known) if (re.test(n)) return font;
  return undefined;
}
