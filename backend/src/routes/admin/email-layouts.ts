/**
 * Email layouts — the Standard Template Library's visual email builder (migration 168).
 * Mounted at /api/admin/email-layouts behind requireTenantAdmin (routes/admin/index.ts).
 *
 * The design travels as JSON; the server parses, validates and compiles it (services/emailDesign/), so the
 * builder's rules hold against any client. Preview compiles without saving; publish freezes the compiled email.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import express from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import { resolveRequestBaseUrl } from "../../services/crmConnectionInfo.js";
import { listTenantEmailAssets } from "../../services/dam/emailPublicAssets.js";
import { designFromPastedHtml, parseDesign, validateDesign, type EmailDesign } from "../../services/emailDesign/design.js";
import { attachImportedAssets, cleanEmailHtml, MAX_IMPORT_HTML } from "../../services/emailDesign/htmlImport.js";
import { importOutsideImages } from "../../services/emailDesign/htmlImportImages.js";
import { assertHtmlBlocksAllowed, assertHtmlImportAllowed, htmlImportAccess, HtmlImportAccessError } from "../../services/emailDesign/htmlImportAccess.js";
import { compileDesign } from "../../services/emailDesign/compile.js";
import {
  EmailLayoutError, layoutErrorStatus,
  createEmailLayout, duplicateEmailLayout, getEmailLayout, listEmailLayouts,
  publishEmailLayout, retireEmailLayout, saveEmailLayoutDesign,
} from "../../services/emailDesign/layouts.js";

const router: IRouter = Router();

// A design with pictures and rich text outgrows express's ~100 KB default body limit.
router.use(express.json({ limit: "1mb" }));

const idOf = (req: Request): number | null => {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

function sendLayoutError(res: Response, err: unknown): void {
  if (err instanceof HtmlImportAccessError) {
    res.status(403).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof EmailLayoutError) {
    res.status(layoutErrorStatus(err.code)).json({ error: err.code, message: err.message, issues: err.issues ?? [] });
    return;
  }
  throw err;
}

router.get("/", async (req: Request, res: Response) => {
  const brandId = Number(req.query.brand_id);
  const layouts = await listEmailLayouts(req.tenantDb!, { brandId: Number.isInteger(brandId) && brandId > 0 ? brandId : null });
  res.json({ layouts });
});

// The builder's image picker: every active email-ready copy (DAM, migration 167), path + absolute URL.
router.get("/email-images", async (req: Request, res: Response) => {
  const base = resolveRequestBaseUrl(req);
  const rows = await listTenantEmailAssets(rawDb, req.tenantId!);
  res.json({
    images: rows.map((r) => ({
      id: r.id,
      assetId: r.asset_id,
      fileName: r.file_name,
      alt: r.alt_text ?? "",
      brandId: r.brand_id,
      width: r.width_px,
      height: r.height_px,
      path: `/api/public-asset/${r.token}.${r.ext}`,
      url: `${base}/api/public-asset/${r.token}.${r.ext}`,
    })),
  });
});

// ---------------------------------------------------------------------------
// Pasted HTML (plan Phase 5)
//
// GET  /html-import          may this user paste HTML here? (the builder shows the tools only then)
// POST /import-html { html, whole, apply }
//   apply false: clean it and REPORT what was removed and which pictures are not from the library, with
//                a preview — nothing is stored.
//   apply true:  the same, then copy the outside pictures into the asset library as DRAFT assets and return
//                the Custom HTML block (whole = also a full design: the email, then the attached documents,
//                mandatory information and footer places every approved email needs).
// ---------------------------------------------------------------------------
router.get("/html-import", async (req: Request, res: Response) => {
  res.json(await htmlImportAccess(req.tenantDb!, req.session.userId!));
});

router.post("/import-html", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const html = typeof body.html === "string" ? body.html : "";
  const whole = body.whole === true;
  try {
    await assertHtmlImportAllowed(req.tenantDb!, req.session.userId!);
  } catch (err) {
    sendLayoutError(res, err);
    return;
  }
  if (!html.trim()) { res.status(400).json({ error: "html_required", message: "Paste the email's HTML first." }); return; }
  if (html.length > MAX_IMPORT_HTML) {
    res.status(413).json({ error: "html_too_large", message: `The HTML is ${Math.round(html.length / 1024)} KB; the import takes up to ${MAX_IMPORT_HTML / 1024} KB.` });
    return;
  }
  const cleaned = cleanEmailHtml(html);
  if (body.apply !== true) {
    const design = designFromPastedHtml(cleaned, whole ? cleaned.look : {});
    const compiled = compileDesign(design, { assetBaseUrl: resolveRequestBaseUrl(req), sampleDocuments: true });
    res.json({ report: cleaned.report, preview: compiled.html, bytes: Buffer.byteLength(cleaned.html, "utf8") });
    return;
  }
  const images = await importOutsideImages(rawDb, req.tenantId!, req.session.userId!, cleaned.report.outsideImages, whole ? "whole email" : "Custom HTML block");
  const assets = new Map(images.filter((i) => i.assetId).map((i) => [i.marker, i.assetId!]));
  const block = { html: attachImportedAssets(cleaned.html, assets), css: cleaned.css };
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", action: "email_layout.html_imported", module: "email_layouts",
    targetType: "tenant", targetId: req.tenantId!, tenantId: req.tenantId!,
    after: { whole, removed: cleaned.report.removed, imagesCopied: images.filter((i) => i.assetId).length, imagesFailed: images.filter((i) => !i.assetId).length },
  });
  res.json({
    block,
    // A whole email brings its own look (brand colour, text colour, font, page background), so the
    // layout's buttons, mandatory information and footer match it.
    design: whole ? designFromPastedHtml(block, cleaned.look) : null,
    look: cleaned.look,
    report: cleaned.report,
    images,
  });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const detail = await createEmailLayout(req.tenantDb!, {
      name: String(body.name ?? ""),
      brandId: Number.isInteger(Number(body.brandId)) && Number(body.brandId) > 0 ? Number(body.brandId) : null,
      language: typeof body.language === "string" && body.language.trim() ? body.language.trim() : null,
      description: typeof body.description === "string" ? body.description : null,
      createdBy: req.session.userId!,
      // "branded" | "followup" | "newsletter" | "blank"; anything else falls back to branded.
      starter: typeof body.starter === "string" ? body.starter : null,
    });
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "email_layout.create",
      module: "email_layouts", targetType: "email_layout", targetId: detail.layout.id,
      entityType: "email_layout", entityId: String(detail.layout.id), entityLabel: detail.layout.name,
      tenantId: req.tenantId ?? null, source: "api",
    });
    res.status(201).json(detail);
  } catch (err) {
    sendLayoutError(res, err);
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    res.json(await getEmailLayout(req.tenantDb!, id));
  } catch (err) {
    sendLayoutError(res, err);
  }
});

router.put("/:id/design", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const prevRow = await req.tenantDb!.get<{ design_json: string }>(
      "SELECT design_json FROM email_layout_versions WHERE layout_id = ? ORDER BY version DESC LIMIT 1", [id],
    );
    let incoming: EmailDesign | null = null;
    try { incoming = parseDesign(body.design); } catch { /* the save below reports it */ }
    if (incoming) {
      let previous: EmailDesign | null = null;
      try { previous = prevRow ? parseDesign(prevRow.design_json) : null; } catch { previous = null; }
      await assertHtmlBlocksAllowed(req.tenantDb!, req.session.userId!, incoming, previous);
    }
    const { detail, issues } = await saveEmailLayoutDesign(req.tenantDb!, {
      layoutId: id,
      design: body.design,
      revision: Number(body.revision ?? -1),
      actorId: req.session.userId!,
    });
    res.json({ revision: detail.version.revision, version: detail.version.version, issues });
  } catch (err) {
    sendLayoutError(res, err);
  }
});

// Live preview: compile what the builder holds right now, without saving. Pictures are absolutised with the
// request's own origin so the sandboxed iframe loads them from this very server.
router.post("/:id/preview", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let design;
  try {
    design = parseDesign(body.design);
  } catch (err) {
    res.status(422).json({ error: "invalid_design", message: err instanceof Error ? err.message : "unreadable" });
    return;
  }
  const compiled = compileDesign(design, { assetBaseUrl: resolveRequestBaseUrl(req), sampleDocuments: true });
  res.json({ html: compiled.html, text: compiled.text, bytes: compiled.bytes, issues: [...validateDesign(design), ...compiled.issues] });
});

router.post("/:id/publish", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    const note = typeof (req.body ?? {}).note === "string" ? String(req.body.note) : null;
    const approvalDocumentNumber = typeof (req.body ?? {}).approvalDocumentNumber === "string" ? String(req.body.approvalDocumentNumber) : null;
    const detail = await publishEmailLayout(req.tenantDb!, { layoutId: id, actorId: req.session.userId!, note, approvalDocumentNumber });
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "email_layout.publish",
      module: "email_layouts", targetType: "email_layout", targetId: id,
      entityType: "email_layout", entityId: String(id), entityLabel: detail.layout.name,
      tenantId: req.tenantId ?? null,
      after: { version: detail.version.version, content_hash: detail.version.content_hash, change_note: detail.version.change_note ?? null, approval_document: approvalDocumentNumber },
      source: "api",
    });
    res.json(detail);
  } catch (err) {
    sendLayoutError(res, err);
  }
});

router.post("/:id/duplicate", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    const detail = await duplicateEmailLayout(req.tenantDb!, {
      layoutId: id,
      name: String((req.body ?? {}).name ?? ""),
      actorId: req.session.userId!,
    });
    res.status(201).json(detail);
  } catch (err) {
    sendLayoutError(res, err);
  }
});

router.post("/:id/retire", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    await retireEmailLayout(req.tenantDb!, id);
    res.status(204).end();
  } catch (err) {
    sendLayoutError(res, err);
  }
});

export default router;
