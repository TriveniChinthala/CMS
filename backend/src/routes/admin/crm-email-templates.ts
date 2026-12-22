// ---------------------------------------------------------------------------
// Admin: CRM Email Template Lifecycle management
//
// GET    /api/admin/crm-email-templates/feature   — is the CRM Email workspace switched on for this tenant?
// GET    /api/admin/crm-email-templates/library   — the CRM templates (drafts and submitted) with their status
// POST   /api/admin/crm-email-templates/templates — create a CRM template (from a layout)
// GET    /api/admin/crm-email-templates/templates/:key — draft CRM details + latest status of one template
// PUT    /api/admin/crm-email-templates/templates/:key/draft — save CRM details / fields of a draft
// DELETE /api/admin/crm-email-templates/templates/:key — delete a CRM template that was never submitted
// GET    /api/admin/crm-email-templates           — list lifecycle entries
// GET    /api/admin/crm-email-templates/distributed-documents — documents distributed to the CRM
// POST   /api/admin/crm-email-templates           — submit custom template for approval
// GET    /api/admin/crm-email-templates/:id        — get lifecycle entry + send history
// GET    /api/admin/crm-email-templates/:id/publish-check — publish readiness checklist
// PATCH  /api/admin/crm-email-templates/:id/validity — edit validity window of an approved entry
// POST   /api/admin/crm-email-templates/:id/reopen   — send an approved entry back for changes
// GET    /api/admin/crm-email-templates/review-setup — the content type and workflow a submission is reviewed by
//
// MLR review (migration 182): a submission is a version of a review DOCUMENT, decided in the document workflow
// (services/crmEmailDocument.ts). Reviewers never need this workspace; publishers and tenant admins do.
// POST   /api/admin/crm-email-templates/:id/publish   — publish approved entry to CRM
// POST   /api/admin/crm-email-templates/:id/withdraw  — withdraw published entry (re-pushes Withdrawn to CRM)
// GET    /api/admin/crm-email-templates/:id/crm-payload — dry-run of the CRM publish payload
// PATCH  /api/admin/crm-email-templates/:id/crm — edit CRM details while pending approval
//
// Mounted behind requireTenantAdmin in routes/admin/index.ts.
// ---------------------------------------------------------------------------

import { kindOf } from "../../services/crmEmailFragments.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { isCrmEmailFeatureEnabled } from "../../services/crmOAuth.js";
import { resolvePublicBaseUrl, resolveRequestBaseUrl } from "../../services/crmConnectionInfo.js";
import { writeAudit } from "../../services/audit.js";
import { verifySessionPassword } from "../../services/passwordVerification.js";
import { isValidCustomEventKey, type EmailTemplateRow } from "../../services/emailTemplates.js";
import { FONT_SIZES, footerLinesOf, themePalette, getTheme, isThemeId, fillSampleHtml, fillSampleTokens, renderThemedEmail, themeForBrand, validateFooter } from "../../services/crmEmailThemes.js";
import { parseDesign, validateDesign, validateAgainstBase } from "../../services/emailDesign/design.js";
import { compileDesign } from "../../services/emailDesign/compile.js";
import { fragmentsByLog, getFragmentSendHistory, getFragmentUsage, getTemplateUsage } from "../../services/crmEmailLog.js";
import { viewerHelper } from "../../services/webCapture/viewerHelper.js";
import { assertHtmlBlocksAllowed, HtmlImportAccessError } from "../../services/emailDesign/htmlImportAccess.js";
import { HTML_CSP } from "../../lib/htmlSandbox.js";
import { diagnoseViewLink, getTemplatePreviewLinks, getTemplateViewStats, getViewStatsByRequest } from "../../services/crmEmailViewLinks.js";
import { resolveReviewContentType, reviewDocumentsFor, reviewSubmitContext } from "../../services/crmEmailDocument.js";
import { listTransitionCandidates, suggestTransitionAssignee } from "../../services/document.js";
import { KIND_LABELS, REQUIRED_KINDS, deleteRequiredContent, listRequiredContent, saveRequiredContent } from "../../services/crmEmailRequiredContent.js";
import { listTestAddresses, saveTestAddresses, sendMeATest, stageTemplateInCrm } from "../../services/crmEmailStaging.js";
import { getSenderIdentity, saveSenderIdentity } from "../../services/crmEmailMarket.js";
import {
  submitTemplateForCrmApproval,
  buildEmailReviewBody,
  publishApprovedTemplateToCrm,
  resyncPublishedTemplate,
  templateHasLinksInBody,
  verifyPublishedPayload,
  withdrawCrmTemplate,
  listCrmTemplateLifecycles,
  listCrmTemplateFacets,
  countCrmTemplatesByStatus,
  getCrmTemplateLifecycle,
  getCrmSendHistory,
  updateCrmMetadata,
  updateApprovalValidity,
  reopenApprovedTemplate,
  evaluatePublishReadiness,
  listDistributedDocuments,
  applyDistributedSource,
  CRM_LANGUAGES,
  type CrmLanguage,
  productRequiredForTemplate,
  resolveCmsDocumentId,
  approvalCodeFor,
  previewCrmPayload,
  countryNamesOf,
  buildCrmTemplateFile,
  loadTemplateDocuments,
  brandUrlsFor,
  themesAvailableTo,
  crmErrorHttpStatus,
  CrmEmailTemplateServiceError,
  predictTemplateDocumentUrls,
  parseAttachmentLabels,
  validateAttachmentLabels,
  validateTemplateFields,
  type CrmTemplateField,
  fieldSampleValues,
  fieldSampleHtml,
  fieldValueProblems,
  fieldsForWire,
  parseTemplateFields,
  normaliseSubject,
  renderPlainPreviewHtml,
  materializeFrozenRender,
  buttonPaletteOf,
  latestLifecycleUnderReview,
  type CrmTemplateStatus,
} from "../../services/crmEmailTemplates.js";

const router: IRouter = Router();

// The platform admin switches the Approved Email function per tenant. When it is
// off the whole workspace is gone: every route but /feature answers 404.
router.use(async (req: Request, res: Response, next) => {
  if (req.path === "/feature") return next();
  if (!(await isCrmEmailFeatureEnabled(req.tenantDb!))) {
    res.status(404).json({ error: "crm_email_disabled" });
    return;
  }
  next();
});

// A PUBLISHER (the crm_email.approve permission, not a tenant admin) sees the submitted templates with
// preview, metadata, review status and history, sets the validity of an approved one and publishes it to
// Salesforce. Designing, submitting and withdrawing stay with tenant admins. MLR reviewers decide in the review
// document (migration 182) and need nothing here.
const PUBLISHER_ROUTES: Array<[method: string, path: RegExp]> = [
  ["GET", /^\/$/],
  ["GET", /^\/\d+$/],
  ["GET", /^\/\d+\/crm-payload$/],
  ["GET", /^\/\d+\/publish-check$/],
  ["GET", /^\/\d+\/verify-payload$/],
  ["PATCH", /^\/\d+\/validity$/],
  ["POST", /^\/\d+\/publish$/],
  ["POST", /^\/\d+\/resync$/],
];
router.use((req: Request, res: Response, next) => {
  if (res.locals.crmEmailReviewer !== true || req.path === "/feature") return next();
  const allowed = PUBLISHER_ROUTES.some(([method, path]) => method === req.method && path.test(req.path));
  if (!allowed) {
    res.status(403).json({ error: "crm_email_admin_required", message: "Tenant Admin role required for this action." });
    return;
  }
  next();
});

router.get("/feature", async (req: Request, res: Response): Promise<void> => {
  res.json({ enabled: await isCrmEmailFeatureEnabled(req.tenantDb!) });
});

// The brand themes THIS tenant has (decided by its slug and name; most tenants have none and use the plain email),
// and the one that fits a brand name.
router.get("/themes", async (req: Request, res: Response): Promise<void> => {
  const mine = await themesAvailableTo(req.tenantId!);
  const suggested = themeForBrand(typeof req.query.brand === "string" ? req.query.brand : "", mine);
  res.json({
    themes: mine.map((t) => ({ id: t.id, name: t.name, primary: t.primary, ink: t.ink, onPrimary: t.onPrimary, background: t.background, accents: t.accents, claim: t.claim, strapline: t.strapline, logo: t.logos[t.logos.length - 1].file, hero: t.hero, colors: themePalette(t) })),
    suggested: suggested?.id ?? null,
    // The text designer is for every tenant: these are its colours without a brand, and its sizes.
    plainColors: themePalette(null),
    fontSizes: FONT_SIZES,
  });
});

// The email as the doctor will see it, for the editor's live preview: the brand theme, or the plain layout.
router.post("/preview", async (req: Request, res: Response): Promise<void> => {
  const b = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const bodyHtml = str(b.bodyHtml);
  if (bodyHtml.length > 200_000) {
    res.status(413).json({ error: "template_too_large" });
    return;
  }
  const requested = getTheme(typeof b.themeId === "string" ? b.themeId : null);
  const theme = requested && (await themesAvailableTo(req.tenantId!)).some((t) => t.id === requested.id) ? requested : null;
  const labels = Array.isArray(b.documents) ? b.documents.filter((l): l is string => typeof l === "string").slice(0, 50) : [];
  // The template's rep fields (picklists, text inputs): the preview shows a sample where each {{key}} sits. A field list
  // that is not valid yet is ignored, so the preview still draws while the author is still working on it.
  // `choices` is the option the author picked for each picklist in the preview (field key -> option value).
  const choices: Record<string, string> = {};
  if (b.choices && typeof b.choices === "object" && !Array.isArray(b.choices)) {
    for (const [k, v] of Object.entries(b.choices as Record<string, unknown>)) if (typeof v === "string") choices[k] = v;
  }
  // `mode: "rep"` draws each field as the rep sees it on the iPad (a dropdown, a text box); anything else is the doctor's text.
  const repView = b.mode === "rep";
  let sampleValues: Record<string, string> = {};
  let sampleHtml: Record<string, string> | null = null;
  try {
    const validFields = validateTemplateFields(b.fields);
    sampleValues = fieldSampleValues(validFields, choices);
    if (repView) sampleHtml = fieldSampleHtml(validFields, choices);
  } catch {
    /* preview without the field samples */
  }
  // The subject the doctor sees has its tokens filled; the preview shows samples in the same places.
  const subject = fillSampleTokens(normaliseSubject(str(b.subject)), sampleValues, false);
  if (theme) {
    res.json({
      subject,
      html: renderThemedEmail({
        theme, subject: str(b.subject), headline: str(b.headline), preheader: str(b.preheader), bodyHtml,
        brand: str(b.brand), assetBaseUrl: resolveRequestBaseUrl(req), footerLines: footerLinesOf(validateFooter(b.footer).text),
        documents: labels.length > 0 ? labels.map((label) => ({ label, url: "#" })) : null, sample: true, sampleValues, sampleHtml,
      }),
    });
    return;
  }
  // No brand look: the doctor gets only the paragraphs built from the body text, each document as its label. There is
  // no header, greeting or footer around it, so the preview has none either.
  res.json({ subject, html: fillSampleTokens(fillSampleHtml(renderPlainPreviewHtml(bodyHtml, labels), sampleHtml), sampleValues) });
});

interface CrmDraft {
  sourceDocumentId: number | null;
  /**
   * An email without documents: the Product Master SKU its brand, SKU code and product come from, and its language
   * (with a document both come from the document). Null for an email about a document.
   */
  skuId: number | null;
  language: string | null;
  /** The brand of that SKU, read from the Product Master when the draft is saved. */
  brand: string | null;
  templateName: string;
  allowedContent: string[];
  attachmentLabels: Record<string, string>;
  /** The brand theme id, or null for the plain email. */
  theme: string | null;
  /** The designer's footer lines (newline separated); empty = the standard address. */
  footer: string;
  fields: unknown[];
  /** G1: a template's fragment slot settings (min/max, product restriction, allow-list); null = the default. */
  fragmentSlot: unknown;
}

function parseDraft(raw: string | null | undefined): CrmDraft | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CrmDraft>;
    return {
      sourceDocumentId: Number.isInteger(v.sourceDocumentId) ? (v.sourceDocumentId as number) : null,
      skuId: Number.isInteger(v.skuId) ? (v.skuId as number) : null,
      language: CRM_LANGUAGES.includes(v.language as CrmLanguage) ? (v.language as string) : null,
      brand: typeof v.brand === "string" && v.brand.trim() ? v.brand.trim() : null,
      templateName: typeof v.templateName === "string" ? v.templateName : "",
      allowedContent: Array.isArray(v.allowedContent) ? v.allowedContent.map(String) : [],
      attachmentLabels: parseAttachmentLabels(JSON.stringify(v.attachmentLabels ?? {})),
      theme: isThemeId(v.theme) ? v.theme : null,
      footer: typeof v.footer === "string" ? v.footer : "",
      fields: Array.isArray(v.fields) ? v.fields : [],
      fragmentSlot: v.fragmentSlot && typeof v.fragmentSlot === "object" ? v.fragmentSlot : null,
    };
  } catch {
    return null;
  }
}

/** The newest lifecycle row of every template key, for the library cards. */
async function latestLifecycleByKey(req: Request) {
  const rows = await req.tenantDb!.all<{
    id: number; email_template_key: string; version: number; crm_status: string; cms_document_id: string | null;
    brand: string | null; valid_until: string | null; crm_published_at: string | null; fields_json: string | null;
    allowed_content_ids: string | null; source_document_id: number | null; document_id: number | null;
    product_id: number | null; product_name: string | null;
  }>(
    `SELECT id, email_template_key, version, crm_status, cms_document_id, brand, valid_until,
            crm_published_at, fields_json, allowed_content_ids, source_document_id, document_id, product_id, product_name
       FROM crm_email_template_lifecycle ORDER BY id`,
    [],
  );
  const out = new Map<string, (typeof rows)[number]>();
  for (const r of rows) out.set(r.email_template_key, r);
  return out;
}

const countJson = (raw: string | null | undefined) => {
  try {
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.length : 0;
  } catch {
    return 0;
  }
};

router.get("/library", async (req: Request, res: Response): Promise<void> => {
  const tdb = req.tenantDb!;
  const templates = await tdb.all<EmailTemplateRow & { crm_draft_json: string | null }>(
    "SELECT * FROM email_templates WHERE is_custom = 1 AND is_crm = 1 ORDER BY updated_at DESC, event_type",
    [],
  );
  const latest = await latestLifecycleByKey(req);
  const usage = await getTemplateUsage(tdb, req.tenantId!);
  // G1: a fragment's usage is the emails that carried it (with their opens and clicks).
  const fragmentUsage = await getFragmentUsage(tdb, req.tenantId!);
  const docsById = new Map((await listDistributedDocuments(tdb, req.tenantId!)).map((d) => [d.id, d]));
  res.json({
    templates: templates.map((t) => {
      const lc = latest.get(t.event_type) ?? null;
      const draft = parseDraft(t.crm_draft_json);
      return {
        eventType: t.event_type,
        // G1: "template" (an email reps send) or "fragment" (an approved block reps add to a template's slot).
        kind: kindOf((t as typeof t & { crm_kind?: string | null }).crm_kind),
        label: t.label ?? t.event_type,
        subject: t.subject_template,
        updatedAt: t.updated_at,
        // A submitted template carries its brand; a draft takes it from the document it is for, or (an email without
        // documents) from its Product Master SKU.
        brand: lc?.brand ?? (draft?.sourceDocumentId ? docsById.get(draft.sourceDocumentId)?.brand ?? null : draft?.brand ?? null),
        sourceDocument: draft?.sourceDocumentId
          ? (() => {
              const d = docsById.get(draft.sourceDocumentId!);
              return d ? { id: d.id, documentNumber: d.documentNumber, title: d.title } : null;
            })()
          : null,
        fieldsCount: lc ? countJson(lc.fields_json) : (draft?.fields.length ?? 0),
        // Documents an email can carry: the one it is about plus the extra ones reps may attach.
        attachmentsCount:
          (lc ? countJson(lc.allowed_content_ids) : (draft?.allowedContent.length ?? 0)) +
          ((lc ? lc.source_document_id : draft?.sourceDocumentId) ? 1 : 0),
        lifecycle: lc
          ? {
              id: lc.id,
              version: lc.version,
              status: lc.crm_status,
              cmsDocumentId: lc.cms_document_id,
              brand: lc.brand,
              // G1: the product a fragment is about (a template's slot lists fragments of its product).
              productId: lc.product_id ?? null,
              productName: lc.product_name ?? null,
              validUntil: lc.valid_until,
              publishedAt: lc.crm_published_at,
              emailsSent: kindOf((t as typeof t & { crm_kind?: string | null }).crm_kind) === "fragment" ? (fragmentUsage.get(lc.id)?.sent ?? 0) : (usage.get(lc.id)?.sent ?? 0),
              ...(kindOf((t as typeof t & { crm_kind?: string | null }).crm_kind) === "fragment"
                ? { fragmentUsage: fragmentUsage.get(lc.id) ?? { sent: 0, opened: 0, clicked: 0, lastSentAt: null } }
                : {}),
            }
          : null,
      };
    }),
  });
});

router.post("/templates", async (req: Request, res: Response): Promise<void> => {
  const b = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const label = typeof b.label === "string" ? b.label.trim() : "";
  const subject = typeof b.subject === "string" ? b.subject : "";
  let body = typeof b.bodyHtml === "string" ? b.bodyHtml : "";
  const headline = typeof b.headline === "string" && b.headline.trim() ? b.headline.trim().slice(0, 200) : null;
  const preheader = typeof b.preheader === "string" && b.preheader.trim() ? b.preheader.trim().slice(0, 300) : null;
  // G1 (migration 193): an email template (default) or an email fragment.
  if (b.kind !== undefined && b.kind !== "template" && b.kind !== "fragment") {
    res.status(400).json({ error: "invalid_body", message: "kind must be template or fragment." });
    return;
  }
  const kind = b.kind === "fragment" ? "fragment" : "template";
  // Migration 170: created from a PUBLISHED library layout, the template runs on the design engine. The layout's
  // design is COPIED into the draft (later library edits never touch it); the legacy body is just a note.
  const layoutVersionId = Number(b.layoutVersionId);
  let layoutVersion: { id: number; design_json: string } | null = null;
  if (Number.isInteger(layoutVersionId) && layoutVersionId > 0) {
    layoutVersion = (await req.tenantDb!.get<{ id: number; design_json: string }>(
      "SELECT id, design_json FROM email_layout_versions WHERE id = ? AND status = 'published'",
      [layoutVersionId],
    )) ?? null;
    if (!layoutVersion) {
      res.status(404).json({ error: "layout_not_found", message: "This library layout has no published version." });
      return;
    }
    if (!body.trim()) body = "<p>Designed in the visual builder.</p>";
  }
  if (!label || label.length > 100 || !subject.trim() || subject.length > 300 || !body.trim() || body.length > 200_000) {
    res.status(400).json({ error: "invalid_body", message: "A name (max 100), a subject (max 300) and a body are required." });
    return;
  }
  const tdb = req.tenantDb!;
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^[^a-z]+/, "").slice(0, 40) || "template";
  let key = "";
  for (let i = 0; i < 20; i++) {
    const candidate = `crm_${slug}${i === 0 ? "" : `_${i + 1}`}`.slice(0, 64);
    if (isValidCustomEventKey(candidate) && !(await tdb.get("SELECT id FROM email_templates WHERE event_type = ?", [candidate]))) {
      key = candidate;
      break;
    }
  }
  if (!key) {
    res.status(409).json({ error: "event_key_exists" });
    return;
  }
  const userId = req.session.userId!;
  await tdb.run(
    `INSERT INTO email_templates
       (event_type, enabled, subject_template, body_html_template, headline_template, preheader_template,
        cta_label, is_custom, is_crm, label, updated_by, updated_at, render_engine, design_json, base_layout_version_id, crm_kind)
     VALUES (?, 1, ?, ?, ?, ?, NULL, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
    [
      key, subject, body, headline, preheader, label, userId, new Date().toISOString(),
      layoutVersion ? "design" : "legacy", layoutVersion?.design_json ?? null, layoutVersion?.id ?? null, kind,
    ],
  );
  await writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "crm_email_template.created",
    targetType: "email_template",
    targetId: null,
    after: { tenant_id: req.tenantId, event_type: key, label, kind },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.status(201).json({ eventType: key, kind });
});

async function crmTemplateRow(req: Request, key: string) {
  return req.tenantDb!.get<EmailTemplateRow & { crm_draft_json: string | null }>(
    "SELECT * FROM email_templates WHERE event_type = ? AND is_custom = 1 AND is_crm = 1",
    [key],
  );
}

router.get("/templates/:key", async (req: Request, res: Response): Promise<void> => {
  const key = String(req.params.key);
  const row = await crmTemplateRow(req, key);
  if (!row) {
    res.status(404).json({ error: "template_not_found" });
    return;
  }
  const lc = (await latestLifecycleByKey(req)).get(key) ?? null;
  const designRow = row as typeof row & { render_engine?: string | null };
  res.json({
    eventType: key,
    kind: kindOf((row as typeof row & { crm_kind?: string | null }).crm_kind),
    renderEngine: designRow.render_engine === "design" ? "design" : "legacy",
    draft: parseDraft(row.crm_draft_json),
    // Migration 182: the review document of the latest submission (comments of a send-back are read there).
    lifecycle: lc ? { id: lc.id, version: lc.version, status: lc.crm_status, documentId: lc.document_id ?? null } : null,
  });
});

// ---------------------------------------------------------------------------
// The draft design of a design-engine template (migration 170). The builder
// edits a COPY of the chosen library layout; the layout's locks are the law
// here (validateAgainstBase) and again at submit, so no client can undo them.
// ---------------------------------------------------------------------------
interface DesignTemplateRow {
  render_engine: string | null;
  design_json: string | null;
  base_layout_version_id: number | null;
  draft_revision: number;
  crm_draft_json: string | null;
}

async function designTemplateRow(req: Request, key: string): Promise<DesignTemplateRow | null> {
  const row = await req.tenantDb!.get<DesignTemplateRow>(
    `SELECT render_engine, design_json, base_layout_version_id, draft_revision, crm_draft_json
       FROM email_templates WHERE event_type = ? AND is_custom = 1 AND is_crm = 1`,
    [key],
  );
  return row && row.render_engine === "design" ? row : null;
}

/** The rep-field keys of the template's SAVED draft, so {{key}} tokens in the design are known. */
function draftFieldKeys(row: DesignTemplateRow): string[] {
  try {
    const draft = row.crm_draft_json ? (JSON.parse(row.crm_draft_json) as { fields?: unknown }) : null;
    return validateTemplateFields(draft?.fields).map((f) => f.key);
  } catch {
    return [];
  }
}

async function baseDesignOf(req: Request, row: DesignTemplateRow) {
  if (!row.base_layout_version_id) return null;
  const base = await req.tenantDb!.get<{ design_json: string }>(
    // P1-3: the version the template was built on, whatever has become of its layout since.
    "SELECT design_json FROM email_layout_versions WHERE id = ? AND published_at IS NOT NULL",
    [row.base_layout_version_id],
  );
  return base ? parseDesign(base.design_json) : null;
}

router.get("/templates/:key/design", async (req: Request, res: Response): Promise<void> => {
  const row = await designTemplateRow(req, String(req.params.key));
  if (!row) { res.status(404).json({ error: "template_not_found", message: "Not a design-engine template." }); return; }
  const design = row.design_json ? parseDesign(row.design_json) : null;
  res.json({
    design,
    baseDesign: await baseDesignOf(req, row),
    revision: row.draft_revision,
    issues: design ? validateDesign(design, draftFieldKeys(row)) : [],
  });
});

router.put("/templates/:key/design", async (req: Request, res: Response): Promise<void> => {
  const key = String(req.params.key);
  const row = await designTemplateRow(req, key);
  if (!row) { res.status(404).json({ error: "template_not_found", message: "Not a design-engine template." }); return; }
  // The review lock: a draft under an active review is a standing target and may not change.
  const reviewing = await latestLifecycleUnderReview(req.tenantDb!, key);
  if (reviewing) {
    res.status(409).json({ error: "under_review", message: "This template is in review. Editing is locked until a reviewer approves it, rejects it or sends it back." });
    return;
  }
  const b = (req.body ?? {}) as Record<string, unknown>;
  let design;
  try {
    design = parseDesign(b.design);
  } catch (err) {
    res.status(422).json({ error: "design_invalid", message: err instanceof Error ? err.message : "unreadable" });
    return;
  }
  // Pasted HTML (plan Phase 5): a new or changed Custom HTML block needs the switch and the permission.
  try {
    let previous = null;
    try { previous = row.design_json ? parseDesign(row.design_json) : null; } catch { previous = null; }
    await assertHtmlBlocksAllowed(req.tenantDb!, req.session.userId!, design, previous);
  } catch (err) {
    if (err instanceof HtmlImportAccessError) { res.status(403).json({ error: err.code, message: err.message }); return; }
    throw err;
  }
  // Locks are hard: a save that changes what the layout fixed is refused outright.
  const baseDesign = await baseDesignOf(req, row);
  if (baseDesign) {
    const lockIssues = validateAgainstBase(baseDesign, design);
    if (lockIssues.length > 0) {
      res.status(422).json({ error: "design_locked", message: lockIssues.map((i) => i.message).join(" "), issues: lockIssues });
      return;
    }
  }
  const updated = await req.tenantDb!.run(
    `UPDATE email_templates SET design_json = ?, draft_revision = draft_revision + 1,
            updated_by = ?, updated_at = ?
      WHERE event_type = ? AND is_crm = 1 AND render_engine = 'design' AND draft_revision = ?`,
    [JSON.stringify(design), req.session.userId!, new Date().toISOString(), key, Number(b.revision ?? -1)],
  );
  if (updated.changes === 0) {
    res.status(409).json({ error: "stale_draft_design", message: "Someone else saved this design meanwhile. Reload to pick up their changes." });
    return;
  }
  res.json({ revision: row.draft_revision + 1, issues: validateDesign(design, draftFieldKeys(row)) });
});

// Live preview of the draft design: the same compiler as publish, with sample document buttons.
router.post("/templates/:key/design-preview", async (req: Request, res: Response): Promise<void> => {
  const row = await designTemplateRow(req, String(req.params.key));
  if (!row) { res.status(404).json({ error: "template_not_found", message: "Not a design-engine template." }); return; }
  const b = (req.body ?? {}) as Record<string, unknown>;
  let design;
  try {
    design = parseDesign(b.design ?? (row.design_json ? JSON.parse(row.design_json) : null));
  } catch (err) {
    res.status(422).json({ error: "design_invalid", message: err instanceof Error ? err.message : "unreadable" });
    return;
  }
  const compiled = compileDesign(design, { assetBaseUrl: resolveRequestBaseUrl(req), sampleDocuments: true });
  const baseDesign = await baseDesignOf(req, row);
  const lockIssues = baseDesign ? validateAgainstBase(baseDesign, design) : [];

  // The editor sends the field DEFINITIONS it holds RIGHT NOW; the saved draft's fields back them
  // up (the read-only review preview sends none). A list that is not valid yet is ignored, so the
  // preview still draws while the author is mid-edit. Live fields win over saved ones by key.
  const fieldsByKey = new Map<string, CrmTemplateField>();
  try {
    const draft = row.crm_draft_json ? (JSON.parse(row.crm_draft_json) as { fields?: unknown }) : null;
    for (const f of validateTemplateFields(draft?.fields)) fieldsByKey.set(f.key, f);
  } catch { /* no saved fields */ }
  try {
    for (const f of validateTemplateFields(b.fields)) fieldsByKey.set(f.key, f);
  } catch { /* preview without the live field samples */ }
  const allFields = [...fieldsByKey.values()];

  // Exactly the legacy editor's preview: "rep" draws each picklist as its dropdown and each text
  // field as a box (what the iPad shows); anything else is the doctor's text — the chosen or
  // default values. PREVIEW ONLY: the compiled design that submit freezes and publish sends keeps
  // the raw {{tokens}}, so the Salesforce payload and the iPad behaviour are untouched.
  const choices: Record<string, string> = {};
  if (b.choices && typeof b.choices === "object" && !Array.isArray(b.choices)) {
    for (const [k, v] of Object.entries(b.choices as Record<string, unknown>)) if (typeof v === "string") choices[k] = v;
  }
  const repView = b.mode !== "doctor";
  const sampleValues = fieldSampleValues(allFields, choices);
  const sampleHtml = repView ? fieldSampleHtml(allFields, choices) : null;
  const previewHtml = fillSampleTokens(fillSampleHtml(compiled.html, sampleHtml), sampleValues);

  res.json({
    html: previewHtml,
    text: compiled.text,
    bytes: compiled.bytes,
    issues: [...validateDesign(design, [...fieldsByKey.keys()]), ...compiled.issues, ...lockIssues],
  });
});

router.put("/templates/:key/draft", async (req: Request, res: Response): Promise<void> => {
  const key = String(req.params.key);
  if (!(await crmTemplateRow(req, key))) {
    res.status(404).json({ error: "template_not_found" });
    return;
  }
  // The review lock: a draft under an active review is a standing target and may not change.
  if (await latestLifecycleUnderReview(req.tenantDb!, key)) {
    res.status(409).json({ error: "under_review", message: "This template is in review. Editing is locked until a reviewer approves it, rejects it or sends it back." });
    return;
  }
  const src = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const labelCheck = validateAttachmentLabels(src.attachmentLabels);
  if (labelCheck.error) {
    res.status(400).json({ error: "invalid_attachment_labels", message: labelCheck.error });
    return;
  }
  const footerCheck = validateFooter(src.footer);
  if (footerCheck.error) {
    res.status(400).json({ error: "invalid_footer", message: footerCheck.error });
    return;
  }
  const sourceDocumentId = Number.isInteger(src.sourceDocumentId) && (src.sourceDocumentId as number) > 0 ? (src.sourceDocumentId as number) : null;
  // Only an email without documents keeps a SKU, its brand and a language of its own.
  const skuId = sourceDocumentId == null && Number.isInteger(src.skuId) && (src.skuId as number) > 0 ? (src.skuId as number) : null;
  const sku = skuId == null
    ? null
    : await req.tenantDb!.get<{ brand_name: string | null }>(
        "SELECT (SELECT b.name FROM brands b WHERE b.id = s.brand_id) AS brand_name FROM skus s WHERE s.id = ? AND s.is_active = 1",
        [skuId],
      );
  if (skuId != null && !sku) {
    res.status(400).json({ error: "invalid_sku", message: "This product SKU is not active in the Product Master." });
    return;
  }
  const draft: CrmDraft = {
    sourceDocumentId,
    skuId,
    language: sourceDocumentId == null && CRM_LANGUAGES.includes(src.language as CrmLanguage) ? (src.language as string) : null,
    brand: sku?.brand_name?.trim() || null,
    templateName: typeof src.templateName === "string" ? src.templateName.slice(0, 255) : "",
    allowedContent: Array.isArray(src.allowedContentCmsDocumentIds) ? src.allowedContentCmsDocumentIds.map(String).slice(0, 50) : [],
    attachmentLabels: labelCheck.labels,
    theme: isThemeId(src.theme) && (await themesAvailableTo(req.tenantId!)).some((t) => t.id === src.theme) ? (src.theme as string) : null,
    footer: footerCheck.text ?? "",
    fields: Array.isArray(src.fields) ? src.fields.slice(0, 20) : [],
    fragmentSlot: src.fragmentSlot && typeof src.fragmentSlot === "object" && !Array.isArray(src.fragmentSlot) ? src.fragmentSlot : null,
  };
  const json = JSON.stringify(draft);
  if (json.length > 100_000) {
    res.status(413).json({ error: "draft_too_large" });
    return;
  }
  await req.tenantDb!.run("UPDATE email_templates SET crm_draft_json = ? WHERE event_type = ? AND is_crm = 1", [json, key]);
  res.json({ ok: true });
});

router.delete("/templates/:key", async (req: Request, res: Response): Promise<void> => {
  const key = String(req.params.key);
  const row = await crmTemplateRow(req, key);
  if (!row) {
    res.status(404).json({ error: "template_not_found" });
    return;
  }
  if ((await latestLifecycleByKey(req)).has(key)) {
    res.status(409).json({
      error: "has_history",
      message: "This template was submitted for approval, so its history is kept. Withdraw it instead.",
    });
    return;
  }
  await req.tenantDb!.run("DELETE FROM email_templates WHERE event_type = ? AND is_crm = 1", [key]);
  await writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "crm_email_template.deleted",
    targetType: "email_template",
    targetId: row.id,
    before: { tenant_id: req.tenantId, event_type: key, label: row.label },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json({ ok: true });
});

function parseId(raw: string | string[] | undefined): number | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** A query parameter that may be repeated (?brand=A&brand=B): its non-empty values, at most 50, each shortened. */
function queryList(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.slice(0, 200)).slice(0, 50);
}

function parsePage(raw: unknown): { limit: number; offset: number } {
  const page = Math.max(1, Number(raw) || 1);
  const limit = 50;
  return { limit, offset: (page - 1) * limit };
}

function handleServiceError(res: Response, err: unknown): void {
  if (err instanceof CrmEmailTemplateServiceError) {
    res.status(crmErrorHttpStatus(err.code)).json({
      error: err.code,
      message: err.message,
      ...(err.details && typeof err.details === "object" ? { details: err.details } : {}),
    });
    return;
  }
  throw err;
}

// ---------------------------------------------------------------------------
// GET /distributed-documents — documents already distributed to the CRM, with
// the brand / SKU / MLR reference / language that will be sent for them.
// ---------------------------------------------------------------------------
router.get("/distributed-documents", async (req: Request, res: Response): Promise<void> => {
  res.json({ rows: await listDistributedDocuments(req.tenantDb!, req.tenantId!) });
});

// ---------------------------------------------------------------------------
// POST /check-link { url } — why a link from a doctor's email does or does not open. Tenant admins only.
// ---------------------------------------------------------------------------
router.post("/check-link", async (req: Request, res: Response): Promise<void> => {
  const url = typeof req.body?.url === "string" ? req.body.url.slice(0, 2000) : "";
  if (!url.trim()) {
    res.status(400).json({ error: "url_required" });
    return;
  }
  const host = (req.get("x-forwarded-host") ?? req.get("host") ?? "").split(",")[0].trim();
  res.json(await diagnoseViewLink(rawDb, req.tenantId!, url, host));
});

// ---------------------------------------------------------------------------
// GET / — list lifecycle entries
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Migration 172 — the workflow review
// ---------------------------------------------------------------------------

// GET /workflow/active — the tenant's active CRM Email workflow, for the submit dialog: when one is
// active, the fixed Medical/Legal/Regulatory pickers and the assigned approver disappear — the route
// and its deciders come from the workflow.
/**
 * A new review document's first step: the one forward transition out of its workflow's first stage, the stage it
 * goes to, and who may take it (with the reviewer to start from). Null when the workflow has no single first step.
 */
async function firstReviewStep(
  tdb: NonNullable<Request["tenantDb"]>,
  objectTypeId: number,
  doc: { brand_id: number | null; category_id: number | null; division_id: number | null },
) {
  const lifecycle = await tdb.get<{ id: number }>(
    `SELECT id FROM lifecycles WHERE object_type_id = ? AND is_active = 1 AND COALESCE(applies_to, 'document') = 'document'
      ORDER BY version ASC LIMIT 1`,
    [objectTypeId],
  );
  if (!lifecycle) return null;
  const first = await tdb.get<{ id: number }>("SELECT id FROM stages WHERE lifecycle_id = ? ORDER BY order_index ASC LIMIT 1", [lifecycle.id]);
  if (!first) return null;
  const forward = await tdb.all<{ id: number; action_label: string; to_stage_id: number; stage_name: string; owner_role_id: number | null }>(
    `SELECT t.id, t.action_label, t.to_stage_id, s.name AS stage_name, s.owner_role_id
       FROM transitions t JOIN stages s ON s.id = t.to_stage_id
      WHERE t.from_stage_id = ? AND t.action_type = 'forward'`,
    [first.id],
  );
  if (forward.length !== 1) return null;
  const t = forward[0];
  const candidates = await listTransitionCandidates(tdb, doc, t.owner_role_id);
  return {
    actionLabel: t.action_label,
    stageName: t.stage_name,
    candidates: candidates.map((c) => ({ id: c.id, name: c.name, email: c.email })),
    suggestedId: await suggestTransitionAssignee(tdb, t.to_stage_id, doc.brand_id, candidates),
  };
}

// GET /review-setup — how a submitted template is MLR-reviewed (migration 182): the content type it becomes a
// document of and that type's workflow. The submit dialog shows it, or why submitting is not possible yet.
router.get("/review-setup", async (req: Request, res: Response): Promise<void> => {
  try {
    // G3: a non-promotional source document is reviewed as non-promotional material.
    const srcForType = Number(req.query.sourceDocumentId);
    const srcType = Number.isInteger(srcForType) && srcForType > 0
      ? (await req.tenantDb!.get<{ content_type: string | null }>("SELECT content_type FROM documents WHERE id = ?", [srcForType]))?.content_type
      : null;
    const type = await resolveReviewContentType(req.tenantDb!, srcType === "non_promotional" ? "non_promotional" : "promotional");
    const workflow = await req.tenantDb!.get<{ name: string; version: number }>(
      `SELECT name, version FROM lifecycles
        WHERE object_type_id = ? AND is_active = 1 AND COALESCE(applies_to, 'document') = 'document'
        ORDER BY version ASC LIMIT 1`,
      [type.objectTypeId],
    );
    // ?templateKey= and ?sourceDocumentId= (optional): whether this submission continues a review document, and
    // the source document's values to start the review document's metadata from.
    const sourceDocumentId = Number(req.query.sourceDocumentId);
    const templateKey = typeof req.query.templateKey === "string" ? req.query.templateKey : null;
    // An email without documents starts its review document from its own saved SKU and language.
    const draft = templateKey
      ? parseDraft((await req.tenantDb!.get<{ crm_draft_json: string | null }>(
          "SELECT crm_draft_json FROM email_templates WHERE event_type = ?", [templateKey],
        ))?.crm_draft_json)
      : null;
    const context = await reviewSubmitContext(req.tenantDb!, {
      emailTemplateKey: templateKey,
      sourceDocumentId: Number.isInteger(sourceDocumentId) && sourceDocumentId > 0 ? sourceDocumentId : null,
      objectTypeId: type.objectTypeId,
      skuId: draft && draft.sourceDocumentId == null ? draft.skuId : null,
      language: draft && draft.sourceDocumentId == null ? draft.language : null,
    });
    // The first review step and who it would go to, so Submit sends the email straight to the reviewers.
    const brandId = draft && draft.sourceDocumentId == null && draft.skuId
      ? (await req.tenantDb!.get<{ brand_id: number | null }>("SELECT brand_id FROM skus WHERE id = ?", [draft.skuId]))?.brand_id ?? null
      : Number.isInteger(sourceDocumentId) && sourceDocumentId > 0
        ? (await req.tenantDb!.get<{ brand_id: number | null }>("SELECT brand_id FROM documents WHERE id = ?", [sourceDocumentId]))?.brand_id ?? null
        : null;
    const firstStep = context.continuesDocument
      ? null
      : await firstReviewStep(req.tenantDb!, type.objectTypeId, { brand_id: brandId, category_id: null, division_id: context.prefillDetails?.divisionId ?? null });
    res.json({
      ready: true,
      firstStep,
      contentType: type.objectTypeName,
      objectTypeId: type.objectTypeId,
      documentTypeId: type.documentTypeId,
      workflow: workflow ? `${workflow.name} v${workflow.version}` : null,
      continuesDocument: context.continuesDocument,
      previousVersion: context.previousVersion,
      prefill: context.prefill,
      prefillDetails: context.prefillDetails,
    });
  } catch (err) {
    if (err instanceof CrmEmailTemplateServiceError) {
      res.json({ ready: false, message: err.message });
      return;
    }
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Required content (P0-6): the fragments every Approved Email of a product must carry. Tenant admins only (the
// router is mounted behind requireTenantAdmin). Registered before "/:id" so the path is not read as an id.
// ---------------------------------------------------------------------------

// P1-11: the tenant's approved sender identity (who the email is from, where replies go). Tenant admins only.
router.get("/sender", async (req: Request, res: Response): Promise<void> => {
  res.json({ sender: await getSenderIdentity(req.tenantDb!) });
});

router.put("/sender", async (req: Request, res: Response): Promise<void> => {
  try {
    const before = await getSenderIdentity(req.tenantDb!);
    const sender = await saveSenderIdentity(req.tenantDb!, (req.body ?? {}) as Record<string, unknown>);
    await writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "crm_email_sender.saved",
      targetType: "tenant_crm_oauth_settings", targetId: req.tenantId ?? null, before, after: sender,
      ipAddress: req.ip ?? null, module: "crm_email_templates", tenantId: req.tenantId ?? null,
    });
    res.json({ sender });
  } catch (err) {
    handleServiceError(res, err);
  }
});

// G2: the tenant's test list (exact addresses or @domain) — who may receive a staged template or a test send.
router.get("/test-addresses", async (req: Request, res: Response): Promise<void> => {
  res.json({ addresses: await listTestAddresses(req.tenantDb!) });
});

router.put("/test-addresses", async (req: Request, res: Response): Promise<void> => {
  try {
    const before = await listTestAddresses(req.tenantDb!);
    const addresses = await saveTestAddresses(req.tenantDb!, (req.body ?? {}).addresses, req.session.userId ?? null);
    await writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "crm_email_test_addresses.saved",
      targetType: "crm_email_test_addresses", targetId: req.tenantId ?? null, before: { addresses: before }, after: { addresses },
      ipAddress: req.ip ?? null, module: "crm_email_templates", tenantId: req.tenantId ?? null,
    });
    res.json({ addresses });
  } catch (err) {
    handleServiceError(res, err);
  }
});

router.get("/required-content", async (req: Request, res: Response): Promise<void> => {
  const tdb = req.tenantDb!;
  res.json({ kinds: REQUIRED_KINDS.map((k) => ({ kind: k, label: KIND_LABELS[k] })), items: await listRequiredContent(tdb) });
});

router.put("/required-content", async (req: Request, res: Response): Promise<void> => {
  const tdb = req.tenantDb!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const productId = body.productId === null || body.productId === undefined || body.productId === "" ? null : Number(body.productId);
  // The source document by id, or by its document number (what an admin sees and types).
  let documentId = Number(body.documentId);
  if (!(documentId > 0) && typeof body.documentNumber === "string" && body.documentNumber.trim()) {
    const doc = await tdb.get<{ id: number }>("SELECT id FROM documents WHERE document_number = ?", [body.documentNumber.trim()]);
    documentId = doc ? Number(doc.id) : 0;
  }
  if ((productId !== null && !Number.isInteger(productId)) || !Number.isInteger(documentId) || documentId <= 0) {
    res.status(400).json({ error: "invalid_request", message: "Choose a product (or all products) and an existing source document." });
    return;
  }
  try {
    const row = await saveRequiredContent(tdb, {
      productId, kind: String(body.kind ?? ""), documentId, text: typeof body.text === "string" ? body.text : null, actorId: req.session.userId!,
      contentScope: typeof body.contentScope === "string" ? body.contentScope : null,
    });
    await writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "crm_email_required_content.saved",
      targetType: "crm_email_required_content", targetId: row.id, after: { productId, kind: row.kind, documentId },
      ipAddress: req.ip ?? null, module: "crm_email_templates", tenantId: req.tenantId ?? null,
    });
    res.json({ item: row });
  } catch (err) {
    handleServiceError(res, err);
  }
});

router.delete("/required-content/:rid", async (req: Request, res: Response): Promise<void> => {
  const tdb = req.tenantDb!;
  const id = parseId(req.params.rid);
  if (!id || !(await deleteRequiredContent(tdb, id))) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await writeAudit(rawDb, {
    actorId: req.session.userId ?? null, actorType: "user", action: "crm_email_required_content.deleted",
    targetType: "crm_email_required_content", targetId: id, ipAddress: req.ip ?? null, module: "crm_email_templates", tenantId: req.tenantId ?? null,
  });
  res.json({ ok: true });
});

router.get("/", async (req: Request, res: Response): Promise<void> => {
  const tdb = req.tenantDb!;
  const tenantId = req.tenantId!;
  const statusFilter = (req.query.status as CrmTemplateStatus | "all" | undefined) ?? "all";
  const { limit, offset } = parsePage(req.query.page);
  const me = req.session.userId!;

  // Reviewers work in the review documents (My Tasks); this list is the CRM Email workspace's.
  const onlyIds: number[] | undefined = undefined;
  // Brand / product / distribution type filters: repeat the parameter for several values (?brand=A&brand=B).
  const facets = { brands: queryList(req.query.brand), productIds: queryList(req.query.product), types: queryList(req.query.type) };
  const { total, rows } = await listCrmTemplateLifecycles(tdb, { tenantId, status: statusFilter, limit, offset, lifecycleIds: onlyIds, facets });
  const statusCounts = await countCrmTemplatesByStatus(tdb, { tenantId, lifecycleIds: onlyIds, facets });
  const facetOptions = await listCrmTemplateFacets(tdb, { tenantId, lifecycleIds: onlyIds });
  // Migration 182: where each submission's review document stands (its workflow stage), shown beside the status.
  const reviews = await reviewDocumentsFor(tdb, rows.map((r) => r.id));

  // Emails Salesforce / the iPad reported per template version.
  const usage = await getTemplateUsage(tdb, tenantId);

  // Enrich with submitter / approver names.
  const enriched = await Promise.all(
    rows.map(async (lc) => {
      const submitterRow = lc.submitted_by
        ? await tdb.get<{ name: string | null; email: string }>(
            "SELECT name, email FROM users WHERE id = ?",
            [lc.submitted_by],
          )
        : null;
      const approverRow = lc.approved_by
        ? await tdb.get<{ name: string | null; email: string }>(
            "SELECT name, email FROM users WHERE id = ?",
            [lc.approved_by],
          )
        : null;
      return {
        ...lc,
        review: reviews.get(lc.id) ?? null,
        emailsSent: usage.get(lc.id)?.sent ?? 0,
        emailsFailed: usage.get(lc.id)?.failed ?? 0,
        lastEmailAt: usage.get(lc.id)?.lastSentAt ?? null,
        submittedByName: submitterRow ? (submitterRow.name || submitterRow.email) : null,
        approvedByName: approverRow ? (approverRow.name || approverRow.email) : null,
      };
    }),
  );

  res.json({
    total,
    page: Math.floor(offset / limit) + 1,
    limit,
    // Templates per status under the same filters (whichever tab is open), and the choices of each filter with counts.
    statusCounts,
    facets: facetOptions,
    rows: enriched,
  });
});

// ---------------------------------------------------------------------------
// POST / — submit custom template for CRM approval
// ---------------------------------------------------------------------------
router.post("/", async (req: Request, res: Response): Promise<void> => {
  const { emailTemplateKey, crm, validFrom, validUntil, reviewDocument } = req.body ?? {};
  if (!emailTemplateKey || typeof emailTemplateKey !== "string") {
    res.status(400).json({ error: "emailTemplateKey_required" });
    return;
  }
  if (!crm || typeof crm !== "object") {
    res.status(400).json({
      error: "crm_metadata_required",
      message: "CRM details (CMS document ID, brand, language, SKU, MLR reference) are required.",
    });
    return;
  }

  try {
    // Brand / SKU / MLR / language, the product and attachments come from distributed documents only. A new template
    // needs a product; a template from before products keeps working without one.
    const kindRow = await req.tenantDb!.get<{ crm_kind: string | null }>("SELECT crm_kind FROM email_templates WHERE event_type = ?", [emailTemplateKey]);
    const kind = kindOf(kindRow?.crm_kind);
    const source = await applyDistributedSource(req.tenantDb!, req.tenantId!, crm, {
      // G1: a fragment is always about exactly one product.
      requireProduct: kind === "fragment" || (await productRequiredForTemplate(req.tenantDb!, emailTemplateKey)),
    });
    // The CRM document id is generated, never typed. Two concurrent submits can
    // pick the same next number; the unique index rejects the second, so retry.
    for (let attempt = 1; ; attempt++) {
      source.crm.cmsDocumentId = await resolveCmsDocumentId(req.tenantDb!, req.tenantId!, {
        emailTemplateKey,
        sourceDocumentNumber: source.sourceDocumentNumber,
        kind,
      });
      try {
        const lifecycle = await submitTemplateForCrmApproval(req.tenantDb!, {
          emailTemplateKey,
          submittedBy: req.session.userId!,
          tenantId: req.tenantId!,
          actorIp: req.ip,
          crm: source.crm,
          sourceDocumentId: source.sourceDocumentId,
          // Migration 182: the review copy of the email (the review document's asset) loads its images from here.
          reviewBaseUrl: resolveRequestBaseUrl(req),
          // The review document's title and metadata from the submit dialog (content type fields by slug).
          reviewDocument: reviewDocument && typeof reviewDocument === "object"
            ? {
                title: typeof reviewDocument.title === "string" ? reviewDocument.title : null,
                data: reviewDocument.data && typeof reviewDocument.data === "object" && !Array.isArray(reviewDocument.data) ? reviewDocument.data : null,
                documentTypeId: Number.isInteger(reviewDocument.documentTypeId) ? reviewDocument.documentTypeId : null,
                divisionId: Number.isInteger(reviewDocument.divisionId) ? reviewDocument.divisionId : null,
                priority: typeof reviewDocument.priority === "string" ? reviewDocument.priority : null,
                methodIds: Array.isArray(reviewDocument.methodIds) ? reviewDocument.methodIds.filter((m: unknown) => Number.isInteger(m)) : null,
                lifecycleId: Number.isInteger(reviewDocument.lifecycleId) ? reviewDocument.lifecycleId : null,
              }
            : null,
          // When the template is valid: asked at submit, shown to the reviewers, kept by the approval.
          validFrom: typeof validFrom === "string" && validFrom.trim() ? validFrom : null,
          validUntil: typeof validUntil === "string" && validUntil.trim() ? validUntil : null,
        });
        // From now on the template belongs to the CRM Email workspace.
        await req.tenantDb!.run("UPDATE email_templates SET is_crm = 1 WHERE event_type = ? AND is_custom = 1", [emailTemplateKey]);
        res.status(201).json(lifecycle);
        return;
      } catch (err) {
        const clash =
          err instanceof CrmEmailTemplateServiceError && err.code === "invalid_crm_metadata";
        if (!clash || attempt >= 3) throw err;
      }
    }
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// GET /:id — lifecycle detail + send history
// ---------------------------------------------------------------------------
router.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }

  const lc = await getCrmTemplateLifecycle(req.tenantDb!, id, req.tenantId!);
  if (!lc) {
    res.status(404).json({ error: "lifecycle_not_found" });
    return;
  }

  // G1: a fragment's history is the emails that carried it; a template's, the emails sent from it.
  const sendHistory = lc.crm_kind === "fragment"
    ? await getFragmentSendHistory(req.tenantDb!, req.tenantId!, id)
    : await getCrmSendHistory(req.tenantDb!, id, req.tenantId!, lc.cms_document_id);
  const fragmentsOfLog = await fragmentsByLog(req.tenantDb!, sendHistory.map((h) => h.id));

  const previewHtml = await buildEmailReviewBody(req.tenantDb!, lc, resolveRequestBaseUrl(req));

  // Which attached documents each reported email linked to, and how often the doctor opened them.
  // A template whose links were written into its body needs no per-email call: nothing is "missing" for its emails.
  const placesDocuments = buildCrmTemplateFile(lc, { documents: await loadTemplateDocuments(req.tenantDb!, lc) }).placesDocuments;
  const linksInBody = templateHasLinksInBody(lc);
  const expectsDocumentLinks = placesDocuments && !linksInBody;
  const views = await getViewStatsByRequest(req.tenantDb!, req.tenantId!, sendHistory.map((h) => h.request_id));
  res.json({
    ...lc,
    // Migration 182: the review document this submission is a version of, where it stands, and its open comments.
    review: (await reviewDocumentsFor(req.tenantDb!, [lc.id])).get(lc.id) ?? null,
    // Opens through the template's own permanent links (no per-email call), per document.
    // What a doctor's click opens, on this server, for the admin to try (published templates only).
    previewLinks: lc.crm_status === "published" ? await getTemplatePreviewLinks(req.tenantDb!, req.tenantId!, lc, resolvePublicBaseUrl(req)) : [],
    templateViewStats: lc.cms_document_id ? await getTemplateViewStats(req.tenantDb!, req.tenantId!, lc.cms_document_id) : [],
    previewHtml,
    sendHistory: sendHistory.map((h) => {
      const documentViews = views.get(h.request_id) ?? [];
      // What the rep chose in the template's fields for this email, and where it differs from what was approved.
      let fieldValues: Record<string, string> | null = null;
      try {
        const parsed = h.placeholder_values ? JSON.parse(h.placeholder_values) : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fieldValues = parsed as Record<string, string>;
      } catch {
        /* an unreadable value is shown as not reported */
      }
      // Only picklist choices are stored, so only they are judged here (a text field value is never kept).
      const fieldProblems = fieldValues
        ? fieldValueProblems(fieldsForWire(parseTemplateFields(lc.fields_json)).filter((f) => f.type === "picklist"), fieldValues, h.status === "sent")
        : [];
      return {
        ...h,
        fieldValues,
        fieldProblems,
        documentViews,
        // G1: the fragments this email carried, in order.
        fragments: fragmentsOfLog.get(h.id) ?? [],
        // The template lists documents but Salesforce never asked for CMS links: the email went out with storage addresses.
        viewLinksMissing: h.status === "sent" && documentViews.length === 0 && expectsDocumentLinks,
      };
    }),
  });
});

// ---------------------------------------------------------------------------
// GET /:id/crm-payload — dry run of what publish would send to Salesforce
// ---------------------------------------------------------------------------
router.get("/:id/crm-payload", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const lc = await getCrmTemplateLifecycle(req.tenantDb!, id, req.tenantId!);
  if (!lc) {
    res.status(404).json({ error: "lifecycle_not_found" });
    return;
  }
  const baseUrl = resolvePublicBaseUrl(req);
  const documents = await loadTemplateDocuments(req.tenantDb!, lc);
  // A published template shows its stored links; before that they are derived, so the dry run equals the publish.
  if (buildCrmTemplateFile(lc).placesDocuments) {
    documents.urls = await predictTemplateDocumentUrls(req.tenantDb!, req.tenantId!, lc, documents, baseUrl);
  }
  // R6: the dry run carries the same approval code as publish, so it predicts the same file and link.
  const code = await approvalCodeFor(req.tenantDb!, lc);
  res.json({ ...previewCrmPayload(lc, { documents, baseUrl, brandAssetUrls: await brandUrlsFor(req.tenantDb!, req.tenantId!, lc, false), countryNames: await countryNamesOf(req.tenantDb!, lc), approvalCode: code.state === "active" ? code.code : null }), baseUrl });
});

// ---------------------------------------------------------------------------
// PATCH /:id/crm — correct CRM details while pending approval
// ---------------------------------------------------------------------------
router.patch("/:id/crm", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    // The MLR review judges a standing target: once submitted, CRM details change by send-back and resubmit.
    const underReview = await req.tenantDb!.get<{ crm_status: string; document_id: number | null }>(
      "SELECT crm_status, document_id FROM crm_email_template_lifecycle WHERE id = ?", [id],
    );
    if (underReview?.document_id && (underReview.crm_status === "in_mlr_review" || underReview.crm_status === "pending_approval")) {
      res.status(409).json({
        error: "under_review",
        message: "This template is in MLR review. Its CRM details change when the review sends it back and it is resubmitted.",
      });
      return;
    }
    // The generated CRM document id is fixed once assigned.
    const current = await getCrmTemplateLifecycle(req.tenantDb!, id, req.tenantId!);
    if (!current) {
      res.status(404).json({ error: "lifecycle_not_found" });
      return;
    }
    const source = await applyDistributedSource(
      req.tenantDb!,
      req.tenantId!,
      req.body?.crm ?? req.body,
      { requireProduct: await productRequiredForTemplate(req.tenantDb!, current.email_template_key) },
    );
    source.crm.cmsDocumentId =
      current.cms_document_id ??
      (await resolveCmsDocumentId(req.tenantDb!, req.tenantId!, {
        emailTemplateKey: current.email_template_key,
        sourceDocumentNumber: source.sourceDocumentNumber,
      }));
    const updated = await updateCrmMetadata(req.tenantDb!, {
      lifecycleId: id,
      tenantId: req.tenantId!,
      actorId: req.session.userId!,
      crm: source.crm,
      sourceDocumentId: source.sourceDocumentId,
      actorIp: req.ip,
    });
    res.json(updated);
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// GET /:id/publish-check — what would block (or degrade) publishing, as a checklist
// ---------------------------------------------------------------------------
router.get("/:id/publish-check", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const lc = await getCrmTemplateLifecycle(req.tenantDb!, id, req.tenantId!);
  if (!lc) {
    res.status(404).json({ error: "lifecycle_not_found" });
    return;
  }
  res.json(await evaluatePublishReadiness(req.tenantDb!, req.tenantId!, lc, Date.now(), { baseUrl: resolvePublicBaseUrl(req) }));
});

// ---------------------------------------------------------------------------
// PATCH /:id/validity — edit the validity window / notes of an approved template
// ---------------------------------------------------------------------------
router.patch("/:id/validity", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const { validFrom, validUntil, notes } = req.body ?? {};
  try {
    res.json(
      await updateApprovalValidity(req.tenantDb!, {
        lifecycleId: id,
        tenantId: req.tenantId!,
        actorId: req.session.userId!,
        validFrom: typeof validFrom === "string" ? validFrom : null,
        validUntil: typeof validUntil === "string" ? validUntil : null,
        notes: typeof notes === "string" ? notes : undefined,
        actorIp: req.ip,
      }),
    );
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /:id/reopen — send an approved (unpublished) template back for changes
// ---------------------------------------------------------------------------
router.post("/:id/reopen", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    res.json(
      await reopenApprovedTemplate(req.tenantDb!, {
        lifecycleId: id,
        tenantId: req.tenantId!,
        actorId: req.session.userId!,
        reason: typeof req.body?.reason === "string" ? req.body.reason : null,
        actorIp: req.ip,
      }),
    );
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /:id/publish — publish an approved lifecycle to Salesforce
// ---------------------------------------------------------------------------
router.post("/:id/publish", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }

  try {
    const updated = await publishApprovedTemplateToCrm(rawDb, {
      lifecycleId: id,
      tenantId: req.tenantId!,
      actorId: req.session.userId ?? null,
      actorIp: req.ip,
      baseUrl: resolvePublicBaseUrl(req),
    });
    res.json(updated);
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// G2: POST /:id/stage — push a template in review or approved to the CRM as a staged copy for testers only
// ---------------------------------------------------------------------------
router.post("/:id/stage", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    res.json(await stageTemplateInCrm(rawDb, { tenantId: req.tenantId!, lifecycleId: id, actorId: req.session.userId!, baseUrl: resolvePublicBaseUrl(req) }));
  } catch (err) {
    handleServiceError(res, err);
  }
});

// G2: POST /:id/test-send — "send me a test": to the signed-in user's own address, if it is on the test list
router.post("/:id/test-send", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    const me = await req.tenantDb!.get<{ email: string }>("SELECT email FROM users WHERE id = ?", [req.session.userId ?? 0]);
    res.json(await sendMeATest(req.tenantDb!, { lifecycleId: id, userEmail: me?.email, actorId: req.session.userId! }));
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// GET /:id/verify-payload — is the payload sent for this template right, and does everything it points to work?
// ---------------------------------------------------------------------------
router.get("/:id/verify-payload", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const lc = await getCrmTemplateLifecycle(req.tenantDb!, id, req.tenantId!);
  if (!lc) {
    res.status(404).json({ error: "lifecycle_not_found" });
    return;
  }
  const checks = await verifyPublishedPayload(rawDb, req.tenantId!, lc, resolvePublicBaseUrl(req));
  res.json({ ok: checks.every((c) => c.status !== "fail"), checks });
});

// ---------------------------------------------------------------------------
// POST /:id/resync — send a published template to Salesforce again (same version), e.g. once its documents exist there
// ---------------------------------------------------------------------------
router.post("/:id/resync", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    res.json(
      await resyncPublishedTemplate(rawDb, {
        lifecycleId: id,
        tenantId: req.tenantId!,
        actorId: req.session.userId ?? null,
        actorIp: req.ip,
        baseUrl: resolvePublicBaseUrl(req),
      }),
    );
  } catch (err) {
    handleServiceError(res, err);
  }
});

// ---------------------------------------------------------------------------
// POST /:id/withdraw — withdraw a published/approved lifecycle
// ---------------------------------------------------------------------------
router.post("/:id/withdraw", async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }

  const { reason, localOnly } = req.body ?? {};

  try {
    const updated = await withdrawCrmTemplate(req.tenantDb!, {
      localOnly: localOnly === true,
      lifecycleId: id,
      tenantId: req.tenantId!,
      withdrawnBy: req.session.userId!,
      reason: reason ?? null,
      actorIp: req.ip,
    });
    res.json(updated);
  } catch (err) {
    handleServiceError(res, err);
  }
});

/**
 * Serve an email for a sandboxed frame. The frame has an opaque origin, so the app's own address must be named
 * in img-src for the email's pictures (logos, heroes under /api/public-asset) to load — a local http address
 * included. Written with end(), not send(): send() sets Content-Type again, and the global HTML sandbox
 * (lib/htmlSandbox.ts) would then put its stricter policy back over this one.
 */
function sendFramedEmail(req: Request, res: Response, html: string): void {
  const appOrigin = new URL(resolveRequestBaseUrl(req)).origin;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", HTML_CSP.replace("img-src 'self' data: blob: https:", `img-src 'self' ${appOrigin} data: blob: https:`));
  res.end(html);
}

// The draft as it stands, rendered like the email (samples in the fields): the editor's preview of a template
// returned to its creator.
router.get("/templates/:key/draft-html", async (req: Request, res: Response): Promise<void> => {
  const tpl = await req.tenantDb!.get<EmailTemplateRow & { render_engine: string | null; design_json: string | null; crm_draft_json: string | null }>(
    "SELECT * FROM email_templates WHERE event_type = ? AND is_custom = 1 AND is_crm = 1",
    [String(req.params.key)],
  );
  if (!tpl) {
    res.status(404).json({ error: "template_not_found" });
    return;
  }
  const draft = parseDraft(tpl.crm_draft_json);
  let fields: CrmTemplateField[] = [];
  try {
    fields = validateTemplateFields(draft?.fields ?? []);
  } catch { /* a half-edited field list: no samples */ }
  const samples = fieldSampleValues(fields);
  const labels = (draft?.allowedContent ?? []).map((n) => draft?.attachmentLabels[n] || n);
  let html: string;
  if (tpl.render_engine === "design" && tpl.design_json) {
    let design;
    try {
      design = parseDesign(JSON.parse(tpl.design_json));
    } catch (err) {
      res.status(422).json({ error: "design_invalid", message: err instanceof Error ? err.message : "unreadable" });
      return;
    }
    const compiled = compileDesign(design, { assetBaseUrl: resolveRequestBaseUrl(req), sampleDocuments: true });
    html = fillSampleTokens(compiled.html, samples);
  } else {
    const theme = draft?.theme ? getTheme(draft.theme) : null;
    html = theme
      ? renderThemedEmail({
          theme, subject: tpl.subject_template, headline: tpl.headline_template ?? null, preheader: tpl.preheader_template ?? null,
          bodyHtml: tpl.body_html_template, brand: null, assetBaseUrl: resolveRequestBaseUrl(req), footerLines: footerLinesOf(draft?.footer ?? ""),
          documents: labels.length > 0 ? labels.map((label) => ({ label, url: "#" })) : null, sample: true, sampleValues: samples,
        })
      : fillSampleTokens(renderPlainPreviewHtml(tpl.body_html_template, labels), samples);
  }
  sendFramedEmail(req, res, html);
});

export default router;
