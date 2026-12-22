import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import { db as rawDb } from "../../db/pg/index.js";
import { getDriverForAsset, getStorageDriver } from "../../services/storageConfig.js";
import { captionRelativePath } from "../../services/dam/paths.js";
import {
  listCaptions,
  getCaption,
  upsertCaption,
  setDefaultCaption,
  deleteCaption,
  extractCaptionText,
  detectCaptionFormat,
} from "../../services/dam/captions.js";
import { checkIsiScrollSpeed } from "../../services/dam/isi-scroll-checker.js";

const router: IRouter = Router();

function idOf(req: Request, key = "id"): number | null {
  const id = Number(req.params[key]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

const uploadCaption = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
}).single("file");

router.get("/assets/:id/captions", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ captions: await listCaptions(rawDb, req.tenantId!, id) });
});

// Serve a caption track for the <track> element.
router.get("/assets/:id/captions/:captionId/file", async (req: Request, res: Response) => {
  const captionId = idOf(req, "captionId");
  if (!captionId) { res.status(400).json({ error: "invalid_id" }); return; }
  const caption = await getCaption(rawDb, req.tenantId!, captionId);
  if (!caption) { res.status(404).json({ error: "not_found" }); return; }
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, "local");
    const bytes = await driver.read(caption.caption_file_path);
    res.setHeader("Content-Type", caption.caption_format === "vtt" ? "text/vtt" : "application/x-subrip");
    res.send(bytes);
  } catch {
    res.status(404).json({ error: "file_missing" });
  }
});

async function handleCaptionUpload(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const asset = await req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [id]);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }

  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }
  if (!/\.(vtt|srt)$/i.test(file.originalname)) {
    res.status(415).json({ error: "Only .vtt and .srt caption files are accepted" });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const languageCode = typeof body.language_code === "string" ? body.language_code.trim() : "";
  if (!languageCode) { res.status(400).json({ error: "language_code is required" }); return; }
  const languageLabel = typeof body.language_label === "string" && body.language_label
    ? body.language_label
    : languageCode.toUpperCase();

  const source = file.buffer.toString("utf8");
  const format = detectCaptionFormat(file.originalname, source);
  const relPath = captionRelativePath(req.tenantId!, id, languageCode, format);
  const driver = await getStorageDriver(req.tenantId!, req.tenantDb!);
  await driver.write(relPath, file.buffer);

  const caption = await upsertCaption(rawDb, req.tenantId!, {
    assetId: id,
    languageCode,
    languageLabel,
    format,
    filePath: relPath,
    text: extractCaptionText(source),
    isDefault: body.is_default === true || body.is_default === "true",
    uploadedBy: req.session.userId!,
  });
  res.status(201).json({ caption });
}

router.post("/assets/:id/captions", uploadCaption, (req, res, next) => {
  handleCaptionUpload(req, res).catch(next);
});

router.patch("/assets/:id/captions/:captionId", async (req: Request, res: Response) => {
  const captionId = idOf(req, "captionId");
  if (!captionId) { res.status(400).json({ error: "invalid_id" }); return; }
  const caption = await setDefaultCaption(rawDb, req.tenantId!, captionId);
  if (!caption) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ caption });
});

router.delete("/assets/:id/captions/:captionId", async (req: Request, res: Response) => {
  const captionId = idOf(req, "captionId");
  if (!captionId) { res.status(400).json({ error: "invalid_id" }); return; }
  const caption = await deleteCaption(rawDb, req.tenantId!, captionId);
  if (!caption) { res.status(404).json({ error: "not_found" }); return; }
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, "local");
    await driver.delete(caption.caption_file_path);
  } catch {
    /* best effort — the row is gone either way */
  }
  res.status(204).end();
});

// POST /api/dam/assets/:id/isi-scroll-check
router.post("/assets/:id/isi-scroll-check", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { isi_text?: unknown; scroll_duration_seconds?: unknown };
  const isiText = typeof body.isi_text === "string" ? body.isi_text : "";
  const duration = Number(body.scroll_duration_seconds);
  if (!isiText.trim()) { res.status(400).json({ error: "isi_text is required" }); return; }
  if (!Number.isFinite(duration) || duration <= 0) {
    res.status(400).json({ error: "scroll_duration_seconds must be a positive number" });
    return;
  }
  res.json(checkIsiScrollSpeed(isiText, duration));
});

export default router;
