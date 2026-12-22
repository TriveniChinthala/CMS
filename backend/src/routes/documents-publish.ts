/**
 * Document publishing — /api/documents/:id/publish*.
 *
 * Mounted at the API root and BEFORE documentsRouter in routes/index.ts, for
 * the same reason assetsRouter and canvaRouter are: documentsRouter's /:id
 * patterns would otherwise swallow every route in this file.
 *
 * AUTHORIZATION, and why validate and publish differ
 * --------------------------------------------------
 * VALIDATE is a dry run that reads only facts about a document the caller can
 * already see, so it carries the same canRead gate as the rest of the document.
 * Making it harder to reach would mean an author could not find out WHY they
 * cannot publish — which is the whole value of the gate being explicit.
 *
 * PUBLISH is a real-world act, so it additionally requires the caller to be
 * able to act on the document. See requirePublisher below.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { canRead, isTenantAdmin, type DocumentRow } from "../services/document.js";
import { listVisibleChannels } from "../services/publishing/channels.js";
import {
  describePublishError,
  publishToChannel,
  publishToChannels,
} from "../services/publishing/publish-engine.js";
import {
  RecallError,
  canRecall,
  recallContent,
} from "../services/publishing/recall-engine.js";
import {
  ChannelNotFoundError,
  DocumentNotFoundError,
  availableChannelsForDocument,
  validateForPublishing,
} from "../services/publishing/publish-validator.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Normalise a target-country list from a request body. */
export function bodyCountries(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is string => typeof c === "string")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

export async function requireReadableDocument(
  req: Request, res: Response, documentId: number,
): Promise<DocumentRow | null> {
  const tdb = req.tenantDb!;
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return null; }
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, req.session.userId!);
  if (!(await canRead(tdb, effectiveRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  return doc;
}

/**
 * POST /api/documents/:id/publish/validate
 *
 * A POST rather than a GET despite writing nothing: the input is a channel plus
 * an arbitrarily long list of target countries, which does not belong in a URL —
 * and country targeting is exactly the kind of detail that should not end up in
 * a proxy access log.
 */
router.post("/documents/:id/publish/validate", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableDocument(req, res, documentId))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const channelId = parseId(body.channel_id);
  if (channelId === null) {
    res.status(400).json({ error: "invalid_request", message: "channel_id is required." });
    return;
  }

  try {
    const report = await validateForPublishing(
      req.tenantDb!, documentId, channelId, bodyCountries(body.target_countries),
    );
    res.json({
      can_publish: report.canPublish,
      blockers: report.blockers,
      warnings: report.warnings,
      checks: report.checks,
    });
  } catch (e) {
    if (e instanceof DocumentNotFoundError) { res.status(404).json({ error: "document_not_found" }); return; }
    if (e instanceof ChannelNotFoundError) { res.status(404).json({ error: "channel_not_found" }); return; }
    throw e;
  }
});

/**
 * Who may actually publish.
 *
 * Narrower than "anyone who can read the document" and broader than the
 * tenant-admin-only gate the older CRM Distribution workspace
 * (routes/distribution.ts) uses. Three paths:
 *
 *   * tenant admin — the existing distribution precedent, kept;
 *   * the document's CREATOR — the person accountable for the material, and the
 *     one the publish button on the document page is for;
 *   * a holder of the approval stage's owner role — the reviewer who signed it
 *     off, who in a small team is often the one who also releases it.
 *
 * Read access alone is deliberately NOT enough. canRead is broad by design in
 * this codebase (it includes a stage_permissions 'view' grant and plain
 * creatorship), and putting material into a market is not a reading act.
 */
async function requirePublisher(
  req: Request, res: Response, doc: DocumentRow,
): Promise<boolean> {
  const tdb = req.tenantDb!;
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);

  if (await isTenantAdmin(tdb, effectiveRoleIds)) return true;
  if (doc.created_by === userId) return true;

  const stage = await tdb.get<{ owner_role_id: number | null }>(
    "SELECT owner_role_id FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  if (stage?.owner_role_id != null && effectiveRoleIds.includes(stage.owner_role_id)) return true;

  res.status(403).json({
    error: "forbidden",
    message:
      "Publishing requires the Tenant Admin role, ownership of this document, "
      + "or the role that owns its current stage.",
  });
  return false;
}

function publishErrorStatus(code: string): number {
  switch (code) {
    case "document_not_found":
    case "channel_not_found":
      return 404;
    // 409, not 403: the caller is permitted to do this, the MATERIAL is not
    // ready. A 403 would send an author to their administrator about a
    // permissions problem they do not have — the same reasoning
    // routes/email-distribution.ts applies to document_not_approved.
    case "publish_blocked":
    case "warnings_unacknowledged":
    case "no_publishable_content":
    case "no_approval_code":
      return 409;
    case "unsupported_format":
      return 501;
    default:
      return 500;
  }
}

function parseScheduledAt(raw: unknown): Date | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "invalid";
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? "invalid" : d;
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string")
    : [];
}

/**
 * Which channels this document can go to, each with a REAL verdict.
 *
 * Returns only ACTIVE channels: an inactive one is not an option the author
 * should be shown and then refused at. The gate runs per channel, so this is
 * the expensive endpoint in the dialog — and deliberately so, because a grid
 * that says "yes" and then refuses at step five has taught nobody anything.
 */
router.get("/documents/:id/publish/available-channels", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableDocument(req, res, documentId))) return;

  const countries = typeof req.query.countries === "string"
    ? req.query.countries.split(",").map((c) => c.trim()).filter((c) => c.length > 0)
    : [];

  const channels = await listVisibleChannels(req.tenantDb!, { activeOnly: true });
  const availability = await availableChannelsForDocument(
    req.tenantDb!, documentId, countries, channels,
  );
  res.json({
    channels: availability.map((a) => ({
      // `config` is deliberately NOT included: it holds endpoints and
      // credentials, and this endpoint is open to any author who can read the
      // document. The admin router is where configuration is read.
      id: a.channel.id,
      channel_code: a.channel.channel_code,
      channel_name: a.channel.channel_name,
      channel_type: a.channel.channel_type,
      description: a.channel.description,
      output_format: a.channel.output_format,
      max_file_size_mb: a.channel.max_file_size_mb,
      supported_content_types: a.channel.supported_content_types,
      sort_order: a.channel.sort_order,
      can_publish: a.can_publish,
      blockers: a.blockers,
      warnings: a.warnings,
    })),
  });
});

router.post("/documents/:id/publish", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await requireReadableDocument(req, res, documentId);
  if (!doc) return;
  if (!(await requirePublisher(req, res, doc))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const channelId = parseId(body.channel_id);
  if (channelId === null) {
    res.status(400).json({ error: "invalid_request", message: "channel_id is required." });
    return;
  }
  const scheduledAt = parseScheduledAt(body.scheduled_at);
  if (scheduledAt === "invalid") {
    res.status(400).json({ error: "invalid_request", message: "scheduled_at is not a valid date." });
    return;
  }

  try {
    const result = await publishToChannel(
      rawDb, req.tenantDb!, req.tenantId!, documentId, channelId, req.session.userId!,
      {
        targetCountries: bodyCountries(body.target_countries),
        targetAudiences: stringList(body.target_audiences),
        scheduledAt,
        distributionListId: parseId(body.distribution_list_id),
        publicationNotes: typeof body.notes === "string" ? body.notes : null,
        acknowledgedWarnings: stringList(body.acknowledged_warnings),
      },
    );
    res.status(201).json(result);
  } catch (e) {
    const described = describePublishError(e);
    res.status(publishErrorStatus(described.code)).json({
      error: described.code, message: described.message, blockers: described.blockers,
    });
  }
});

/**
 * Publish to several channels in one action, each processed INDEPENDENTLY.
 *
 * Always 200 with a per-channel verdict, never a single pass/fail — publishing
 * a brochure to print, the website and the brand portal is three separate
 * real-world acts, and an expired image licence that blocks one has nothing to
 * do with the other two. A 4xx here would discard the successes.
 */
router.post("/documents/:id/publish/multi", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const doc = await requireReadableDocument(req, res, documentId);
  if (!doc) return;
  if (!(await requirePublisher(req, res, doc))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(body.channels) ? body.channels as Array<Record<string, unknown>> : null;
  if (!raw || raw.length === 0) {
    res.status(400).json({ error: "invalid_request", message: "channels[] is required." });
    return;
  }
  const requests = raw
    .map((c) => ({
      channelId: parseId(c.channel_id),
      targetCountries: bodyCountries(c.target_countries),
      targetAudiences: stringList(c.target_audiences),
      acknowledgedWarnings: stringList(c.acknowledged_warnings),
    }))
    .filter((c): c is { channelId: number; targetCountries: string[]; targetAudiences: string[]; acknowledgedWarnings: string[] } =>
      c.channelId !== null);
  if (requests.length === 0) {
    res.status(400).json({ error: "invalid_request", message: "no valid channel_id given." });
    return;
  }

  const scheduledAt = parseScheduledAt(body.scheduled_at);
  if (scheduledAt === "invalid") {
    res.status(400).json({ error: "invalid_request", message: "scheduled_at is not a valid date." });
    return;
  }

  const results = await publishToChannels(
    rawDb, req.tenantDb!, req.tenantId!, documentId, requests, req.session.userId!,
    {
      scheduledAt,
      distributionListId: parseId(body.distribution_list_id),
      publicationNotes: typeof body.notes === "string" ? body.notes : null,
    },
  );
  res.status(200).json({
    results,
    published: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
  });
});

/**
 * POST /api/documents/:id/recall
 *
 * Gated on the compliance roles, NOT on the publisher gate above. Publishing is
 * an ordinary act by the person accountable for the material; recalling
 * declares that something already in market is a problem, sends an urgent
 * instruction to everyone who received it, and is itself a reportable event.
 */
router.post("/documents/:id/recall", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableDocument(req, res, documentId))) return;

  if (!(await canRecall(req.tenantDb!, req.session.userId!))) {
    res.status(403).json({
      error: "forbidden",
      message: "Recalling published material requires the Tenant Admin or Compliance Officer role.",
    });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const result = await recallContent(
      rawDb, req.tenantDb!, req.tenantId!, documentId, req.session.userId!,
      {
        reason: typeof body.reason === "string" ? body.reason : "",
        urgency: typeof body.urgency === "string" ? body.urgency : "",
        replacementDocumentId: parseId(body.replacement_document_id),
      },
    );
    res.status(200).json(result);
  } catch (e) {
    if (e instanceof RecallError) {
      const status = e.code === "document_not_found" || e.code === "replacement_not_found"
        ? 404
        : e.code === "nothing_to_recall" ? 409 : 400;
      res.status(status).json({ error: e.code, message: e.message, details: e.details });
      return;
    }
    throw e;
  }
});

export default router;
