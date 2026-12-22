// Phase 4 — content template CRUD + PDF rendering. Templates are authored
// client-side with Fabric.js (frontend/src/pages/templates/editor.tsx) and
// saved as that canvas's own toJSON() output; rendering walks that JSON and
// translates a small, deliberately-limited set of object types (textbox/
// i-text/text, rect) into pdfmake absolute-positioned content elements.
//
// Not handled: images, groups, and Fabric filters/shadows — a template using
// them still saves and edits fine, they're just skipped on export (visible in
// the editor, not in the PDF). Rendering an actual headless Fabric.js canvas
// server-side (via a DOM/canvas shim) was ruled out as needless risk for the
// esbuild single-file bundle (see build.mjs's header comment on the exact
// same hazard for other libraries) versus this deliberately-scoped translator.
import PdfPrinter from "pdfmake";
import type { Content, TDocumentDefinitions } from "pdfmake/interfaces";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { getReportFonts } from "./reportBranding.js";

export interface ContentTemplateRow {
  id: number;
  tenant_id: number;
  brand_id: number | null;
  name: string;
  canvas_width: number;
  canvas_height: number;
  canvas_json: Record<string, unknown>;
  created_by: number | null;
  created_at: string;
  updated_at: string | null;
}

const TEMPLATE_COLUMNS =
  "id, tenant_id, brand_id, name, canvas_width, canvas_height, canvas_json, created_by, created_at, updated_at";

export async function listTemplates(tdb: TenantDb): Promise<Omit<ContentTemplateRow, "canvas_json">[]> {
  return tdb.all(
    `SELECT id, tenant_id, brand_id, name, canvas_width, canvas_height, created_by, created_at, updated_at
       FROM content_templates ORDER BY updated_at DESC NULLS LAST, created_at DESC`,
  );
}

export async function getTemplate(tdb: TenantDb, id: number): Promise<ContentTemplateRow | undefined> {
  return tdb.get<ContentTemplateRow>(`SELECT ${TEMPLATE_COLUMNS} FROM content_templates WHERE id = ?`, [id]);
}

export async function createTemplate(
  tdb: TenantDb,
  args: { name: string; brandId: number | null; canvasWidth: number; canvasHeight: number; createdBy: number },
): Promise<ContentTemplateRow> {
  return (await tdb.get<ContentTemplateRow>(
    `INSERT INTO content_templates (name, brand_id, canvas_width, canvas_height, created_by)
     VALUES (?, ?, ?, ?, ?) RETURNING ${TEMPLATE_COLUMNS}`,
    [args.name, args.brandId, args.canvasWidth, args.canvasHeight, args.createdBy],
  )) as ContentTemplateRow;
}

export async function updateTemplate(
  tdb: TenantDb,
  id: number,
  patch: { name?: string; canvasJson?: Record<string, unknown> },
): Promise<ContentTemplateRow | undefined> {
  return tdb.get<ContentTemplateRow>(
    `UPDATE content_templates SET
       name = COALESCE(?, name),
       canvas_json = COALESCE(?, canvas_json),
       updated_at = now()
     WHERE id = ? RETURNING ${TEMPLATE_COLUMNS}`,
    [patch.name ?? null, patch.canvasJson ? JSON.stringify(patch.canvasJson) : null, id],
  );
}

export async function deleteTemplate(tdb: TenantDb, id: number): Promise<boolean> {
  const result = await tdb.run("DELETE FROM content_templates WHERE id = ?", [id]);
  return (result.changes ?? 0) > 0;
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

// Substitutes {{field_name}} tokens in a template's text objects — e.g.
// {{brand_name}}, {{claim_text}} — with caller-supplied values so the same
// saved template can be reused across brands/claims without re-authoring.
function applyFieldValues(text: string, fieldValues: Record<string, string>): string {
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, key: string) => fieldValues[key] ?? match);
}

function isTextObject(type: string | undefined): boolean {
  return type === "textbox" || type === "text" || type === "i-text";
}

export function renderTemplateToContent(
  template: Pick<ContentTemplateRow, "canvas_json">,
  fieldValues: Record<string, string> = {},
): Content[] {
  const objects = (template.canvas_json?.objects as FabricObjectLike[] | undefined) ?? [];
  const content: Content[] = [];
  for (const obj of objects) {
    const left = obj.left ?? 0;
    const top = obj.top ?? 0;
    if (isTextObject(obj.type)) {
      const text = applyFieldValues(obj.text ?? "", fieldValues);
      if (!text) continue;
      content.push({
        text,
        absolutePosition: { x: left, y: top },
        fontSize: (obj.fontSize ?? 16) * (obj.scaleY ?? 1),
        bold: obj.fontWeight === "bold" || Number(obj.fontWeight) >= 600,
        color: obj.fill ?? "#000000",
        alignment: (obj.textAlign as "left" | "center" | "right") ?? "left",
        font: "Inter",
      } as Content);
    } else if (obj.type === "rect") {
      const width = (obj.width ?? 0) * (obj.scaleX ?? 1);
      const height = (obj.height ?? 0) * (obj.scaleY ?? 1);
      content.push({
        canvas: [{ type: "rect", x: left, y: top, w: width, h: height, color: obj.fill ?? "#e5e7eb" }],
        absolutePosition: { x: 0, y: 0 },
      } as Content);
    }
    // Other object types (image, group, circle, ...) are intentionally
    // skipped — see the file header comment.
  }
  return content;
}

export async function renderTemplateToPdf(
  template: Pick<ContentTemplateRow, "canvas_width" | "canvas_height" | "canvas_json">,
  fieldValues: Record<string, string> = {},
): Promise<Uint8Array> {
  const printer = new PdfPrinter(getReportFonts());
  const docDefinition: TDocumentDefinitions = {
    pageSize: { width: template.canvas_width, height: template.canvas_height },
    pageMargins: [0, 0, 0, 0],
    defaultStyle: { font: "Inter" },
    content: renderTemplateToContent(template, fieldValues),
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
