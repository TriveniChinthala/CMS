// Section D — renders a design_instance's saved canvas (design_instances.
// canvas_data, an array of plain Fabric object descriptors — see
// contentTemplates.ts's renderTemplateToContent for the same style of
// translator, reused here rather than duplicated) into a PDF via pdfmake.
//
// design_templates.page_width_mm/page_height_mm are named "mm" but are only
// really millimeters for the print-sized templates (A4 = 210x297, etc.) —
// the screen-based ones (Electronic Detail Aid 1024x768, Social 1080x1080,
// Website 1440x900, ...) store pixel dimensions in the same columns (see
// migration 038). pdfmake's pageSize is in POINTS. So: page/zone values under
// 500 are treated as real millimeters and converted (1mm = 2.8346pt);
// anything larger is passed through as-is — a good-enough page size for a
// digital-first export where physical print dimensions don't apply, not a
// claim of print-accurate output for those subtypes.
import PdfPrinter from "pdfmake";
import type { Content, TDocumentDefinitions } from "pdfmake/interfaces";
import { getReportFonts } from "./reportBranding.js";

const MM_TO_PT = 2.8346;
const MM_LIKE_THRESHOLD = 500;

function toPoints(value: number): number {
  return value <= MM_LIKE_THRESHOLD ? value * MM_TO_PT : value;
}

interface FabricObjectLike {
  type?: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  scaleX?: number;
  scaleY?: number;
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  fontWeight?: string | number;
  fill?: string;
  textAlign?: string;
}

function isTextObject(type: string | undefined): boolean {
  return type === "textbox" || type === "text" || type === "i-text";
}

export function designInstanceToContent(canvasData: FabricObjectLike[]): Content[] {
  const content: Content[] = [];
  for (const obj of canvasData) {
    const left = toPoints(obj.left ?? 0);
    const top = toPoints(obj.top ?? 0);
    if (isTextObject(obj.type)) {
      const text = obj.text ?? "";
      if (!text) continue;
      content.push({
        text,
        absolutePosition: { x: left, y: top },
        fontSize: toPoints(obj.fontSize ?? 16) * (obj.scaleY ?? 1),
        bold: obj.fontWeight === "bold" || Number(obj.fontWeight) >= 600,
        color: obj.fill ?? "#000000",
        alignment: (obj.textAlign as "left" | "center" | "right") ?? "left",
        font: "Inter",
      } as Content);
    } else if (obj.type === "rect") {
      const width = toPoints((obj.width ?? 0) * (obj.scaleX ?? 1));
      const height = toPoints((obj.height ?? 0) * (obj.scaleY ?? 1));
      content.push({
        canvas: [{ type: "rect", x: left, y: top, w: width, h: height, color: obj.fill ?? "#e5e7eb" }],
        absolutePosition: { x: 0, y: 0 },
      } as Content);
    }
    // Other object types (image placeholders, groups, ...) are intentionally
    // skipped — same documented gap as Phase 4's contentTemplates.ts.
  }
  return content;
}

export async function renderDesignInstanceToPdf(
  template: { page_width_mm: number; page_height_mm: number },
  canvasData: FabricObjectLike[],
): Promise<Uint8Array> {
  const printer = new PdfPrinter(getReportFonts());
  const docDefinition: TDocumentDefinitions = {
    pageSize: { width: toPoints(template.page_width_mm), height: toPoints(template.page_height_mm) },
    pageMargins: [0, 0, 0, 0],
    defaultStyle: { font: "Inter" },
    content: designInstanceToContent(canvasData),
  };
  const doc = printer.createPdfKitDocument(docDefinition);
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    doc.on("error", reject);
    doc.end();
  });
}

// Section D's "HTML export for email templates" requirement — a minimal,
// email-client-safe table layout (inline styles, no external CSS) covering
// text and rect objects the same way the PDF path does.
export function designInstanceToHtml(canvasData: FabricObjectLike[], widthPx: number): string {
  const rows = canvasData
    .filter((o) => isTextObject(o.type) || o.type === "rect")
    .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))
    .map((obj) => {
      if (obj.type === "rect") {
        const h = Math.round((obj.height ?? 0) * (obj.scaleY ?? 1));
        return `<tr><td style="background-color:${obj.fill ?? "#e5e7eb"};height:${h}px;line-height:${h}px;font-size:1px;">&nbsp;</td></tr>`;
      }
      const bold = obj.fontWeight === "bold" || Number(obj.fontWeight) >= 600;
      return `<tr><td style="font-family:${obj.fontFamily ?? "Arial"},sans-serif;font-size:${obj.fontSize ?? 16}px;font-weight:${bold ? "bold" : "normal"};color:${obj.fill ?? "#000000"};text-align:${obj.textAlign ?? "left"};padding:8px;">${escapeHtml(obj.text ?? "")}</td></tr>`;
    })
    .join("\n");
  return `<table role="presentation" width="${widthPx}" cellpadding="0" cellspacing="0" border="0" style="width:${widthPx}px;max-width:100%;">\n${rows}\n</table>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
