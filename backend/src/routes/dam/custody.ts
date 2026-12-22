import { Router, type IRouter, type Request, type Response } from "express";
import PdfPrinter from "pdfmake";
import type { TDocumentDefinitions } from "pdfmake/interfaces";
import { db as rawDb } from "../../db/pg/index.js";
import { requireUser } from "../../middleware/auth.js";
import { getReportFonts } from "../../services/reportBranding.js";
import {
  getChainOfCustody,
  type CustodyEvent,
  type CustodyItemType,
} from "../../services/dam/chain-of-custody.js";
import { holdsForItem } from "../../services/dam/legal-hold.js";

const router: IRouter = Router();
router.use(requireUser);

function idOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function filterByType(events: CustodyEvent[], types: string[] | null): CustodyEvent[] {
  if (!types || types.length === 0) return events;
  const wanted = new Set(types);
  return events.filter((e) => wanted.has(e.event_type));
}

function typesParam(req: Request): string[] | null {
  const raw = req.query.event_type;
  if (raw == null) return null;
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const out = list.map((v) => String(v).trim()).filter(Boolean);
  return out.length > 0 ? out : null;
}

async function handleTimeline(
  req: Request,
  res: Response,
  itemType: CustodyItemType,
): Promise<void> {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const events = filterByType(
    await getChainOfCustody(rawDb, req.tenantId!, itemType, id),
    typesParam(req),
  );
  res.json({
    item_type: itemType,
    item_id: id,
    events,
    legal_holds: await holdsForItem(rawDb, req.tenantId!, itemType, id),
  });
}

router.get("/documents/:id/chain-of-custody", (req, res, next) => {
  handleTimeline(req, res, "document").catch(next);
});

router.get("/dam/assets/:id/chain-of-custody", (req, res, next) => {
  handleTimeline(req, res, "asset").catch(next);
});

function buildCustodyPdf(
  title: string,
  subtitle: string,
  events: CustodyEvent[],
): TDocumentDefinitions {
  return {
    pageSize: "A4",
    pageMargins: [40, 50, 40, 50],
    defaultStyle: { font: "Inter", fontSize: 9 },
    content: [
      { text: title, fontSize: 16, bold: true, margin: [0, 0, 0, 4] },
      { text: subtitle, fontSize: 9, color: "#6b7280", margin: [0, 0, 0, 12] },
      {
        table: {
          headerRows: 1,
          widths: [95, 70, 90, "*"],
          body: [
            [
              { text: "Timestamp", bold: true },
              { text: "Event", bold: true },
              { text: "Actor", bold: true },
              { text: "Description", bold: true },
            ],
            ...events.map((e) => [
              e.timestamp.replace("T", " ").slice(0, 19),
              e.event_type,
              e.actor.name ?? (e.actor.id != null ? `#${e.actor.id}` : "system"),
              e.hash ? `${e.description}\nhash: ${e.hash.slice(0, 16)}…` : e.description,
            ]),
          ],
        },
        layout: "lightHorizontalLines",
      },
      {
        text: `${events.length} event(s). Generated ${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC.`,
        fontSize: 8,
        color: "#6b7280",
        margin: [0, 12, 0, 0],
      },
    ],
  };
}

router.get("/documents/:id/chain-of-custody/export", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await req.tenantDb!.get<{ document_number: string; title: string }>(
    "SELECT document_number, title FROM documents WHERE id = ?",
    [id],
  );
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }
  const events = filterByType(
    await getChainOfCustody(rawDb, req.tenantId!, "document", id),
    typesParam(req),
  );

  const printer = new PdfPrinter(getReportFonts());
  const pdf = printer.createPdfKitDocument(
    buildCustodyPdf("Chain of Custody", `${doc.document_number} — ${doc.title}`, events),
  );
  const chunks: Buffer[] = [];
  pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
  pdf.on("end", () => {
    const buffer = Buffer.concat(chunks);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${encodeURIComponent(`chain-of-custody-${doc.document_number}.pdf`)}"`,
    );
    res.setHeader("Content-Length", String(buffer.length));
    res.send(buffer);
  });
  pdf.end();
});

export default router;
