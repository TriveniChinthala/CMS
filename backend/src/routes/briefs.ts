/**
 * Smart Brief Wizard API — Roadmap #58.
 *
 * Mounted at /api/briefs (see routes/index.ts). Its own top-level resource
 * rather than a participant in the hand-sequenced /documents mounts, for the
 * same reason document-binders.ts and review-meetings.ts are: a brief is not a
 * document. It is the INPUT that may or may not produce one.
 *
 * Every authorization decision is delegated to services/briefs.ts, which
 * mirrors the create-document gate in routes/documents.ts and defers to
 * canRead() for anything about the generated document. There is no gate in
 * this file that is not also in that service, deliberately — a second check
 * here would be a second place for the two to disagree.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { logActivity } from "../services/analytics/activity-logger.js";
import { AiUnavailableError } from "../services/aiClient.js";
import { BriefDocumentError, buildBriefHtml, buildBriefPdf } from "../services/briefDocument.js";
import {
  BRIEF_STEPS,
  BriefError,
  createBrief,
  deleteBrief,
  getBriefWithGuidance,
  listBriefs,
  submitBriefWithGeneration,
  submitBriefWithoutGeneration,
  updateBrief,
} from "../services/briefs.js";
import { generateBriefVariants } from "../services/briefVariants.js";
import { getPerformanceInsights } from "../services/briefPerformanceInsights.js";
import { listPersonas } from "../services/ai/personas.js";
import { CampaignError } from "../services/campaign.js";

const router: IRouter = Router();

router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Map a BriefError onto an HTTP status.
 *
 * The forbidden/not-found split matters here: a brief the caller may not read
 * returns 403 rather than 404 only because the service already refused to load
 * it — the caller learns nothing about a brief in another tenant, which the
 * tenantDb wrapper has already made invisible.
 */
function sendBriefError(res: Response, e: BriefError): void {
  const status =
    e.code === "brief_not_found" ? 404
      : e.code === "brief_forbidden" || e.code === "content_type_not_permitted" || e.code === "brand_not_permitted" ? 403
        : e.code === "brief_already_submitted" ? 409
          : 400;
  res.status(status).json({ error: e.code, message: e.message, details: e.details });
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof BriefError) { sendBriefError(res, e); return; }
    if (e instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", message: e.message });
      return;
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Static shape — the step definitions, so the wizard renders from the server's
// list rather than a duplicated frontend constant.
// Mounted BEFORE /:id so "steps" is not parsed as an id.
// ---------------------------------------------------------------------------

router.get("/steps", (_req: Request, res: Response) => {
  res.json({ steps: BRIEF_STEPS });
});

/**
 * F2 — the ACTIVE personas the wizard's audience step offers as cards.
 *
 * Served here rather than from /api/admin/personas so an ordinary author can
 * PICK a persona without holding tenant-admin, while editing what a persona
 * says to the model stays admin-only. Mounted before /:id, like /steps.
 */
router.get("/personas", async (req: Request, res: Response) => {
  res.json({ personas: await listPersonas(req.tenantDb!, { activeOnly: true }) });
});

/**
 * F3 — "similar content has performed like this", for the messages step.
 *
 * Returns has_enough_data:false with an explanatory message rather than a
 * percentage computed from two sends; see the service's header for why that
 * refusal is the important behaviour here.
 */
router.get("/performance-insights", async (req: Request, res: Response) => {
  const num = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  res.json(await getPerformanceInsights(req.tenantDb!, {
    brandId: num(req.query.brand_id),
    contentTypeId: num(req.query.content_type_id ?? req.query.document_type_id),
    countryCode: typeof req.query.country_code === "string" ? req.query.country_code : null,
  }));
});

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  const statusRaw = req.query.status;
  const status = statusRaw === "draft" || statusRaw === "submitted" ? statusRaw : undefined;
  res.json({ briefs: await listBriefs(req.tenantDb!, req.session.userId!, { status }) });
});

router.post("/", async (req: Request, res: Response) => {
  await handle(res, async () => {
    const brief = await createBrief(req.tenantDb!, req.session.userId!, req.body ?? {});
    res.status(201).json({ brief });
  });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    res.json(await getBriefWithGuidance(req.tenantDb!, id, req.session.userId!));
  });
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const brief = await updateBrief(req.tenantDb!, id, req.session.userId!, req.body ?? {});
    res.json({ brief });
  });
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    await deleteBrief(req.tenantDb!, id, req.session.userId!);
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// Formatted brief document — Roadmap #60
// ---------------------------------------------------------------------------

/**
 * GET /briefs/:id/document?format=html|pdf
 *
 * One endpoint with a format parameter rather than two, the opposite of the
 * choice made for the two submit endpoints above — and for the same reason.
 * These two really are one operation: identical authorization, identical
 * content, identical failure modes, and the PDF is literally the HTML after a
 * conversion step. The submit endpoints differ in all of those.
 *
 * Authorization is buildBriefHtml's, which is getBrief's, which is
 * canReadBrief's. There is no separate rule for the export.
 */
router.get("/:id/document", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const formatRaw = req.query.format;
  const format = formatRaw === "pdf" ? "pdf" : formatRaw === undefined || formatRaw === "html" ? "html" : null;
  if (format === null) { res.status(400).json({ error: "invalid_format", message: "format must be html or pdf" }); return; }

  await handle(res, async () => {
    try {
      if (format === "pdf") {
        const { filename, pdf } = await buildBriefPdf(req.tenantDb!, id, req.session.userId!);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(pdf);
        return;
      }
      const { filename, html } = await buildBriefHtml(req.tenantDb!, id, req.session.userId!);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      // inline, not attachment: the HTML export is meant to be previewed in a
      // tab. The PDF is the one people send on, so that one downloads.
      res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
      res.send(html);
    } catch (e) {
      if (e instanceof BriefDocumentError) {
        // 503, not 500: the brief is fine and the HTML export still works —
        // this environment simply has no LibreOffice. Same contract
        // conversionRunner.ts gives an uploaded Office file.
        res.status(503).json({ error: e.code, message: e.message });
        return;
      }
      throw e;
    }
  });
});

// ---------------------------------------------------------------------------
// Submission — the two paths
// ---------------------------------------------------------------------------

/**
 * Two endpoints rather than one with a `generate: boolean` flag.
 *
 * They are genuinely different operations with different failure modes: one
 * can return 503 because an AI provider is down and the other cannot, one
 * produces a document and the other produces nothing. A boolean would have
 * made "why did my submit return 503?" depend on a field in the body.
 */
router.post("/:id/submit", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const result = await submitBriefWithoutGeneration(req.tenantDb!, id, req.session.userId!);
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "brief_submitted",
      actorUserId: req.session.userId!,
      eventData: {
        brief_id: id,
        generated: false,
        brand_id: result.brief.brand_id,
        country_code: result.brief.country_code,
        document_type_id: result.brief.document_type_id,
        claim_count: result.brief.claim_ids.length,
      },
    });
    res.json(result);
  });
});

router.post("/:id/submit-and-generate", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const result = await submitBriefWithGeneration(
      rawDb, req.tenantDb!, req.tenantId!, id, req.session.userId!,
    );
    // Same event type the existing POST /api/ai/generate-from-brief emits, so
    // the activity feed and any adoption metric counting brief submissions
    // keep counting the same thing however the brief was written.
    void logActivity(rawDb, {
      tenantId: req.tenantId!,
      eventType: "brief_submitted",
      actorUserId: req.session.userId!,
      eventData: {
        brief_id: id,
        generated: true,
        brand_id: result.brief.brand_id,
        country_code: result.brief.country_code,
        document_type_id: result.brief.document_type_id,
        claim_count: result.brief.claim_ids.length,
        document_id: result.generation.documentId,
      },
    });
    res.json(result);
  });
});

/**
 * F1 — POST /briefs/:id/generate-variants
 *
 * One brief, one document per requested content type, all filed under one
 * campaign. A third submission endpoint rather than a flag on the second, for
 * the same reason there are two above: this one answers 200 with per-variant
 * outcomes even when some variants failed, which the single-document endpoint
 * never does.
 */
router.post("/:id/generate-variants", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const documentTypeIds = Array.isArray(body.target_content_types)
    ? body.target_content_types.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const claimIds = Array.isArray(body.claims_ids)
    ? body.claims_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : undefined;

  await handle(res, async () => {
    // getBriefWithGuidance applies the same read gate every other brief route
    // does, so the variant path cannot be used to generate from someone else's
    // brief.
    const { brief } = await getBriefWithGuidance(req.tenantDb!, id, req.session.userId!);
    try {
      const result = await generateBriefVariants(
        rawDb, req.tenantDb!, req.tenantId!, brief, req.session.userId!,
        {
          documentTypeIds,
          claimIds,
          tone: typeof body.tone === "string" ? body.tone : null,
          audience: typeof body.audience === "string" ? body.audience : null,
          campaignId: Number.isInteger(Number(body.campaign_id)) ? Number(body.campaign_id) : null,
        },
      );
      void logActivity(rawDb, {
        tenantId: req.tenantId!,
        eventType: "brief_submitted",
        actorUserId: req.session.userId!,
        eventData: {
          brief_id: id,
          generated: true,
          variant_count: result.succeeded,
          variant_failures: result.failed,
          campaign_id: result.campaign.id,
          brand_id: brief.brand_id,
          country_code: brief.country_code,
          claim_count: (claimIds ?? brief.claim_ids).length,
        },
      });
      res.json(result);
    } catch (e) {
      if (e instanceof CampaignError) {
        res.status(400).json({ error: e.code, message: e.message });
        return;
      }
      throw e;
    }
  });
});

export default router;
