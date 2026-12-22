import PdfPrinter from "pdfmake";
import type { Content, ContentTable, TDocumentDefinitions } from "pdfmake/interfaces";
import { getSciagenLogoBytes, getReportFonts } from "./reportBranding.js";

// Shared layout for the tenant-facing PDF reports (Adoption, Workflow
// Insights) so every report carries the same branded header, footer, cards
// and tables.
//
// Design tokens — reused from the app's own brand (frontend/src/index.css's
// Inter font stack, and the indigo already used throughout the dashboard's
// recharts colors) so the report visually matches the product, not just the
// PDF's own invented palette.
const COLOR_NAVY = "#0d0d33";
const COLOR_MUTED = "#6b7280";
const COLOR_CARD_BG = "#f4f4fb";
const COLOR_HEADER_BG = "#eef0fc";
const COLOR_BORDER = "#e2e4f0";
const COLOR_ZEBRA = "#f9fafb";

export const CHART_WIDTH = 260;
export const TOP_N = 8; // rows shown per side-table — keeps a chart+table pair to one page (see `unbreakable` below)

export function png(buf: Buffer): string {
  return `data:image/png;base64,${buf.toString("base64")}`;
}

export function statCard(label: string, value: string | number): Content {
  return {
    stack: [
      { text: label, style: "statLabel" },
      { text: String(value), style: "statValue" },
    ],
    fillColor: COLOR_CARD_BG,
    margin: [10, 8, 10, 8],
    border: [false, false, false, false],
  } as Content;
}

// A row of stat cards laid out as a borderless table so each cell can carry
// its own fillColor — pdfmake has no "card with background" primitive
// outside of a table cell or a canvas rectangle.
export function statCardRow(cards: Content[]): ContentTable {
  return {
    table: { widths: cards.map(() => "*"), body: [cards] },
    layout: {
      hLineWidth: () => 0,
      vLineWidth: () => 0,
      paddingLeft: () => 4,
      paddingRight: () => 4,
      paddingTop: () => 4,
      paddingBottom: () => 4,
    },
  };
}

// A table with a header row and zebra-striped body. Numbers are
// right-aligned. `widths` defaults to a flexible first column and
// content-sized others — the shape of the label/count side-tables beside
// every chart.
export function dataTable(
  headers: string[],
  rows: Array<Array<string | number>>,
  widths: string[] = headers.map((_, i) => (i === 0 ? "*" : "auto")),
): ContentTable {
  return {
    table: {
      widths,
      headerRows: 1,
      body: [
        headers.map((h) => ({ text: h, style: "tableHeader" })),
        ...rows.map((row) => row.map((v) => ({
          text: String(v),
          style: typeof v === "number" ? "tableCellRight" : "tableCell",
        }))),
      ],
    },
    layout: {
      hLineWidth: (i: number) => (i === 0 || i === 1 ? 1 : 0),
      vLineWidth: () => 0,
      hLineColor: () => COLOR_BORDER,
      fillColor: (rowIndex: number) => (rowIndex === 0 ? COLOR_HEADER_BG : rowIndex % 2 === 0 ? COLOR_ZEBRA : null),
      paddingLeft: () => 8,
      paddingRight: () => 8,
      paddingTop: () => 5,
      paddingBottom: () => 5,
    },
  };
}

// Heading + chart image + side data table, kept together on one page —
// pdfmake's `unbreakable` knows the block's real rendered height before
// deciding whether to page-break.
export function chartSection(
  title: string,
  chartImageKey: string | null,
  table: ContentTable | null,
  emptyText: string,
): Content {
  const body: Content = chartImageKey && table
    ? { columns: [{ image: chartImageKey, width: CHART_WIDTH }, table], columnGap: 20 }
    : { text: emptyText, style: "body" };
  return {
    unbreakable: true,
    stack: [{ text: title, style: "h2" }, body],
    margin: [0, 0, 0, 16],
  };
}

// Heading + a full-width table, or a muted line when there are no rows. Kept
// together so a heading or header row is never stranded at a page bottom
// (pdfmake still splits a table taller than a whole page).
export function tableSection(title: string, table: ContentTable | null, emptyText: string): Content {
  return {
    unbreakable: true,
    stack: [{ text: title, style: "h2" }, table ?? { text: emptyText, style: "body" }],
    margin: [0, 0, 0, 16],
  };
}

// The shaded "reporting period / generated at / methodology" box under the
// report title.
export function infoBox(lines: string[], note: string): ContentTable {
  return {
    table: {
      widths: ["*"],
      body: [[{
        stack: [
          ...lines.map((text) => ({ text, style: "infoLine" })),
          { text: note, style: "infoMuted", margin: [0, 4, 0, 0] },
        ],
        fillColor: COLOR_CARD_BG,
        margin: [14, 10, 14, 10],
        border: [false, false, false, false],
      }]],
    },
    layout: { hLineWidth: () => 0, vLineWidth: () => 0 },
    margin: [0, 0, 0, 20],
  };
}

/**
 * Renders `content` as a branded LETTER-size PDF: the Sciagen logo and
 * `Sciagen CMS — {reportTitle}` band on every page, the tenant name and page
 * numbers in the footer. `images` holds the chart PNGs the content refers to
 * by key; the logo is added here.
 */
export async function renderReportPdf(
  reportTitle: string,
  tenantName: string,
  images: Record<string, string>,
  content: Content[],
): Promise<Uint8Array> {
  const printer = new PdfPrinter(getReportFonts());
  const logoBytes = getSciagenLogoBytes();
  const allImages = logoBytes ? { ...images, logo: png(logoBytes) } : images;
  const headerText = `Sciagen CMS — ${reportTitle}`;

  const docDefinition: TDocumentDefinitions = {
    pageSize: "LETTER",
    pageMargins: [40, 70, 40, 50],
    images: allImages,
    defaultStyle: { font: "Inter", fontSize: 10, color: "#1f2333" },
    styles: {
      h1: { font: "InterSemiBold", fontSize: 22, color: COLOR_NAVY },
      h1Sub: { font: "InterMedium", fontSize: 13, color: COLOR_MUTED, margin: [0, 2, 0, 0] },
      h2: { font: "InterSemiBold", fontSize: 13, color: COLOR_NAVY, margin: [0, 0, 0, 8] },
      body: { fontSize: 10.5, color: "#1f2333" },
      infoLine: { font: "InterMedium", fontSize: 10, color: "#374151" },
      infoMuted: { fontSize: 8.5, color: COLOR_MUTED, italics: true },
      statLabel: { font: "InterMedium", fontSize: 8.5, color: COLOR_MUTED },
      statValue: { font: "InterSemiBold", fontSize: 16, color: COLOR_NAVY, margin: [0, 2, 0, 0] },
      tableHeader: { font: "InterSemiBold", fontSize: 8.5, color: COLOR_NAVY },
      tableCell: { fontSize: 9, color: "#1f2333" },
      tableCellRight: { fontSize: 9, color: "#1f2333", alignment: "right" },
      footerText: { fontSize: 8, color: COLOR_MUTED },
    },
    // Identical band on every page, so currentPage/pageCount go unused —
    // pdfmake still requires the callback form (vs. a static Content object)
    // to repeat it on every page rather than just the first.
    header: (): Content => ({
      margin: [40, 18, 40, 0],
      table: {
        widths: ["*"],
        body: [[{
          columns: allImages.logo
            ? [
                { image: "logo", fit: [26, 26], width: 32, margin: [0, 2, 0, 0] },
                { text: headerText, font: "InterSemiBold", fontSize: 10, color: COLOR_NAVY, alignment: "right", width: "*", margin: [0, 9, 0, 0] },
              ]
            : [{ text: headerText, font: "InterSemiBold", fontSize: 10, color: COLOR_NAVY, margin: [0, 7, 0, 0] }],
          fillColor: COLOR_HEADER_BG,
          margin: [12, 8, 12, 8],
          border: [false, false, false, false],
        }]],
      },
      layout: { hLineWidth: () => 0, vLineWidth: () => 0 },
    }),
    footer: (currentPage: number, pageCount: number) => ({
      margin: [40, 10, 40, 0],
      columns: [
        { text: tenantName, style: "footerText" },
        { text: `Page ${currentPage} of ${pageCount}`, style: "footerText", alignment: "right" },
      ],
    }),
    content,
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
