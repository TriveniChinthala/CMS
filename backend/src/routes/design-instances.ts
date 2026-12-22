// Section B/D — a document's design instance (the Section D editor's saved
// canvas state). Mounted at root, same convention as assets.ts, and for the
// same reason: it must claim /documents/:id/design before documentsRouter's
// own /documents/:id catch-all would otherwise see it (see routes/index.ts).
import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import { requireUser } from "../middleware/auth";
import {
  canRead, canEdit, getUserRoleIds, isDocumentLocked, type DocumentRow, type StageRow,
} from "../services/document";
import { getDesignTemplate, getDesignTemplateWithZones } from "../services/designTemplates";
import {
  getDesignInstance, createDesignInstance, saveDesignInstance, submitDesignInstance,
} from "../services/designInstances";
import { getBrandGuidelines } from "../services/brandDesignGuidelines";
import { renderDesignInstanceToPdf, designInstanceToHtml } from "../services/designRender";
import {
  uploadDesignInstanceImage, getDesignInstanceImage, readDesignInstanceImageFile,
  MAX_DESIGN_IMAGE_BYTES,
} from "../services/designInstanceImages";

const router: IRouter = Router();
router.use(requireUser);

const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DESIGN_IMAGE_BYTES, files: 1 },
}).single("file");

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  return doc;
}

// Same rule as assets.ts's canWrite: content lock wins over any role grant,
// the creator can always edit their own draft, otherwise it follows the
// current stage's transition permissions.
async function canWriteDesign(req: Request, doc: DocumentRow, userId: number): Promise<boolean> {
  const tdb = req.tenantDb!;
  if (await isDocumentLocked(tdb, doc)) return false;
  if (doc.created_by === userId) return true;
  const stage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
  if (!stage) return false;
  const userRoleIds = await getUserRoleIds(tdb, userId);
  return canEdit(tdb, userRoleIds, stage);
}

router.get("/documents/:id/design", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const instance = await getDesignInstance(req.tenantDb!, doc.id);
  if (!instance) { res.status(404).json({ error: "no_design_instance" }); return; }
  res.json(instance);
});

router.post("/documents/:id/design", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteDesign(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }

  const existing = await getDesignInstance(req.tenantDb!, doc.id);
  if (existing) { res.status(409).json({ error: "design_instance_already_exists" }); return; }

  const templateId = Number(req.body?.templateId);
  if (!Number.isFinite(templateId)) { res.status(400).json({ error: "invalid_template_id" }); return; }
  const template = await getDesignTemplate(req.tenantDb!, templateId);
  if (!template) { res.status(404).json({ error: "template_not_found" }); return; }

  const instance = await createDesignInstance(req.tenantDb!, { documentId: doc.id, templateId, savedBy: userId });
  res.status(201).json(instance);
});

router.patch("/documents/:id/design", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteDesign(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }

  const canvasData = req.body?.canvasData;
  if (!Array.isArray(canvasData)) { res.status(400).json({ error: "invalid_canvas_data" }); return; }

  const instance = await saveDesignInstance(req.tenantDb!, doc.id, { canvasData, savedBy: userId });
  if (!instance) { res.status(404).json({ error: "no_design_instance" }); return; }
  res.json(instance);
});

router.post("/documents/:id/design/submit", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteDesign(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }
  const instance = await submitDesignInstance(req.tenantDb!, doc.id);
  if (!instance) { res.status(404).json({ error: "no_design_instance" }); return; }
  res.json(instance);
});

// Brand guidelines for the document's brand (falling back to the tenant-wide
// default) — a read-only, document-read-gated view for the editor, distinct
// from /api/admin/brand-guidelines which is tenant-admin-only.
router.get("/documents/:id/design/guidelines", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const guidelines = (await getBrandGuidelines(req.tenantDb!, doc.brand_id))
    ?? (await getBrandGuidelines(req.tenantDb!, null));
  if (!guidelines) { res.status(404).json({ error: "not_found" }); return; }
  res.json(guidelines);
});

// Renders the saved canvas to PDF (print/screen templates) or HTML (email
// templates) — used for both the editor's "Preview"/"Export PDF" and the
// final Submit step. Never mutates the design instance or document.
router.post("/documents/:id/design/render", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const instance = await getDesignInstance(req.tenantDb!, doc.id);
  if (!instance) { res.status(404).json({ error: "no_design_instance" }); return; }
  const withZones = await getDesignTemplateWithZones(req.tenantDb!, instance.template_id);
  if (!withZones) { res.status(404).json({ error: "template_not_found" }); return; }

  if (withZones.template.subtype_code === "email") {
    const html = designInstanceToHtml(instance.canvas_data as never[], withZones.template.page_width_mm);
    res.setHeader("Content-Type", "text/html");
    res.send(html);
    return;
  }
  const pdfBytes = await renderDesignInstanceToPdf(withZones.template, instance.canvas_data as never[]);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="document-${doc.id}-design.pdf"`);
  res.send(Buffer.from(pdfBytes));
});

// A designer/marketer dropping a product photo, logo, or diagram directly
// into a canvas zone — any number per document, unlike the single reviewed
// source-creative file in `assets` (see services/designInstanceImages.ts).
router.post("/documents/:id/design/images", uploadImage, async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  if (!(await canWriteDesign(req, doc, userId))) { res.status(403).json({ error: "forbidden" }); return; }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }

  try {
    const image = await uploadDesignInstanceImage(req.tenantDb!, {
      tenantId: req.tenantId!, documentId: doc.id, uploadedBy: userId,
      originalName: file.originalname, buffer: file.buffer,
    });
    res.status(201).json(image);
  } catch (e) {
    res.status(415).json({ error: (e as Error).message });
  }
});

router.get("/documents/:id/design/images/:imageId/file", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return;
  }
  const imageId = Number(req.params.imageId);
  if (!Number.isFinite(imageId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const image = await getDesignInstanceImage(req.tenantDb!, imageId);
  if (!image || image.document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }

  res.setHeader("Content-Type", image.mime_type);
  res.send(readDesignInstanceImageFile(req.tenantId!, image));
});

export default router;
