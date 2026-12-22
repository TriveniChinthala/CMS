/**
 * Publication records — the read side of the market log.
 *
 * Mounted at the API root (not under a prefix) because it owns routes in two
 * namespaces: /documents/:id/publications* and /publications*. It MUST be
 * mounted before documentsRouter in routes/index.ts, for the same reason
 * assetsRouter and canvaRouter are — documentsRouter's /:id patterns would
 * otherwise swallow /documents/:id/publications.
 *
 * AUTHORIZATION. Everything here is gated on being able to READ THE DOCUMENT
 * behind the publication, via the same canRead the rest of the app uses — not
 * on tenant scoping alone. A publication record names the approval code the
 * material went out under, the countries it went to and, through
 * /recipients, the named people who received it. A user who cannot open a
 * document must not be able to learn any of that by guessing a publication id.
 *
 * The one exception is the LIST endpoint, which is tenant-admin: an unfiltered
 * cross-document list cannot be per-document access-checked without either N
 * queries per page or silently returning short pages, and "everything this
 * tenant has in market" is an administrative view rather than an authoring one.
 */

import fs from "node:fs";
import path from "node:path";
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { UPLOADS_ROOT } from "../services/assetStorage.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { canRead, type DocumentRow } from "../services/document.js";
import { db as rawDb } from "../db/pg/index.js";
import { writeAudit } from "../services/audit.js";
import { isTenantAdmin } from "../services/document.js";
import { ExtendError, extendPublication } from "../services/publishing/expiry-publisher.js";
import { listRecalls } from "../services/publishing/recall-engine.js";
import {
  getPublication,
  getPublicationSummary,
  listPublicationRecipients,
  listPublications,
  listPublicationsForDocument,
} from "../services/publishing/publication-records.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function requireReadableDocument(
  req: Request, res: Response, documentId: number,
): Promise<boolean> {
  const tdb = req.tenantDb!;
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return false; }
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, req.session.userId!);
  if (!(await canRead(tdb, effectiveRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Document-scoped. Literal prefixes, declared before /publications/:id so the
// router's own patterns cannot shadow them.
// ---------------------------------------------------------------------------

router.get("/documents/:id/publications", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableDocument(req, res, documentId))) return;
  res.json({ publications: await listPublicationsForDocument(req.tenantDb!, documentId) });
});

/** Feature 7's summary line — counts plus the full history in one round trip. */
router.get("/documents/:id/publication-summary", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.id);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableDocument(req, res, documentId))) return;
  res.json(await getPublicationSummary(req.tenantDb!, documentId));
});

// ---------------------------------------------------------------------------
// Publication-scoped
// ---------------------------------------------------------------------------

/**
 * The cross-document list. Tenant-admin — see the module header.
 *
 * Declared BEFORE /publications/:id: Express matches in declaration order, and
 * a later literal would still be fine here (":id" rejects non-numerics), but
 * keeping the literal first is the convention the rest of this codebase
 * follows and it removes the question entirely.
 */
/**
 * Every recall this tenant has performed. A LITERAL path, declared before
 * /publications/:id so the parameterised route cannot shadow it — the same
 * hand-sequencing routes/index.ts uses for its /documents mounts.
 *
 * Tenant-admin for the same reason the cross-document list is: it is a
 * tenant-wide compliance view, and per-document access-checking an unfiltered
 * list would mean N queries a page or silently short pages.
 */
router.get("/publications/recalls", requireTenantAdmin, async (req: Request, res: Response) => {
  const limit = parseId(req.query.limit) ?? 100;
  res.json({ recalls: await listRecalls(req.tenantDb!, Math.min(limit, 500)) });
});

router.get("/publications", requireTenantAdmin, async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  res.json(await listPublications(req.tenantDb!, {
    status: q.status ?? null,
    channel_id: parseId(q.channel_id),
    document_id: parseId(q.document_id),
    country_code: q.country_code ?? null,
    date_from: q.date_from ?? null,
    date_to: q.date_to ?? null,
    page: parseId(q.page) ?? 1,
    page_size: parseId(q.page_size) ?? undefined,
  }));
});

router.get("/publications/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const publication = await getPublication(req.tenantDb!, id);
  if (!publication) { res.status(404).json({ error: "publication_not_found" }); return; }
  if (!(await requireReadableDocument(req, res, publication.document_id))) return;
  res.json({
    ...publication,
    recipients: await listPublicationRecipients(req.tenantDb!, id),
  });
});

router.get("/publications/:id/recipients", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const publication = await getPublication(req.tenantDb!, id);
  if (!publication) { res.status(404).json({ error: "publication_not_found" }); return; }
  if (!(await requireReadableDocument(req, res, publication.document_id))) return;
  res.json({ recipients: await listPublicationRecipients(req.tenantDb!, id) });
});

/**
 * Push a publication's expiry out.
 *
 * Tenant admin OR the document's owner. Deliberately not the same gate as
 * publishing: extending is a decision about how long material stays in market,
 * which the owner is entitled to make for their own material, and an
 * administrator for anyone's. The HARD limits — never past the approval code's
 * own expiry, never on a revoked or superseded code — are enforced in the
 * service, not here, so no caller can route around them.
 */
router.post("/publications/:id/extend", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const publication = await getPublication(req.tenantDb!, id);
  if (!publication) { res.status(404).json({ error: "publication_not_found" }); return; }
  if (!(await requireReadableDocument(req, res, publication.document_id))) return;

  const tdb = req.tenantDb!;
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const owner = await tdb.get<{ created_by: number }>(
    "SELECT created_by FROM documents WHERE id = ?", [publication.document_id],
  );
  if (!(await isTenantAdmin(tdb, effectiveRoleIds)) && owner?.created_by !== userId) {
    res.status(403).json({
      error: "forbidden",
      message: "Extending a publication requires the Tenant Admin role or ownership of the document.",
    });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const result = await extendPublication(
      rawDb, tdb, req.tenantId!, id, userId,
      {
        newExpiryDate: typeof body.new_expiry_date === "string" ? body.new_expiry_date : "",
        reason: typeof body.reason === "string" ? body.reason : "",
      },
    );
    res.json(result);
  } catch (e) {
    if (e instanceof ExtendError) {
      const status = e.code === "publication_not_found" ? 404
        : e.code === "not_extendable" || e.code === "exceeds_approval"
          || e.code === "approval_not_valid" ? 409
          : 400;
      res.status(status).json({ error: e.code, message: e.message, details: e.details });
      return;
    }
    throw e;
  }
});

/**
 * Take one publication out of market by hand, without recalling the document.
 *
 * Distinct from a recall and not a lesser version of one: this is "we are done
 * with this channel", not "this material is a problem". It sends nobody an
 * urgent notice, flags no translations and leaves every other channel alone.
 * status='expired' rather than a new status, because the effect is identical to
 * reaching the expiry date and a fourth way of being out of market would mean
 * every dashboard query learning about it.
 */
router.post("/publications/:id/unpublish", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const publication = await getPublication(req.tenantDb!, id);
  if (!publication) { res.status(404).json({ error: "publication_not_found" }); return; }
  if (!(await requireReadableDocument(req, res, publication.document_id))) return;

  const tdb = req.tenantDb!;
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const owner = await tdb.get<{ created_by: number }>(
    "SELECT created_by FROM documents WHERE id = ?", [publication.document_id],
  );
  if (!(await isTenantAdmin(tdb, effectiveRoleIds)) && owner?.created_by !== userId) {
    res.status(403).json({ error: "forbidden" });
    return;
  }

  if (publication.status !== "active" && publication.status !== "scheduled") {
    res.status(409).json({
      error: "not_active",
      message: `This publication is already '${publication.status}'.`,
    });
    return;
  }

  await tdb.run(
    "UPDATE publication_records SET status = 'expired', updated_at = NOW() WHERE id = ?",
    [id],
  );
  await tdb.run(
    `INSERT INTO distribution_tracking (publication_id, channel, action, metadata)
     VALUES (?, ?, 'unpublished', ?)`,
    [id, publication.channel_code, JSON.stringify({ unpublished_by: userId, manual: true })],
  );
  await writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "publication_unpublished",
    tenantId: req.tenantId ?? null,
    module: "publishing",
    entityType: "publication_record",
    entityId: id,
    entityLabel: `${publication.document_number} -> ${publication.channel_name}`,
    targetType: "document",
    targetId: publication.document_id,
    source: "ui",
    result: "success",
    before: { status: publication.status },
    after: { status: "expired" },
  });

  res.json({ publication_id: id, status: "expired" });
});

/**
 * The published artifact itself.
 *
 * Keyed on the PUBLICATION ID, never on a path — see publishedUrlForId in
 * publish-engine.ts. The stored path is still re-checked here with a resolve +
 * prefix test before anything is read, because defence in depth on a file read
 * costs two lines and the alternative is arbitrary file disclosure if a path
 * ever reaches the column from somewhere unexpected.
 *
 * Gated on being able to read the DOCUMENT, like every other route in this
 * file: the artifact IS the material.
 */
router.get("/publications/:id/file", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const publication = await getPublication(req.tenantDb!, id);
  if (!publication) { res.status(404).json({ error: "publication_not_found" }); return; }
  if (!(await requireReadableDocument(req, res, publication.document_id))) return;
  if (!publication.published_file_path) {
    res.status(404).json({ error: "no_published_file" });
    return;
  }

  const abs = path.resolve(UPLOADS_ROOT, publication.published_file_path);
  const root = path.resolve(UPLOADS_ROOT);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    res.status(400).json({ error: "invalid_path" });
    return;
  }
  if (!fs.existsSync(abs)) {
    res.status(404).json({ error: "file_missing" });
    return;
  }

  res.type(MIME_BY_FORMAT[publication.published_format] ?? "application/octet-stream");
  // `inline` for the formats a browser renders, `attachment` for the packages.
  // A ZIP rendered inline is just a download with a worse filename.
  const download = publication.published_format.endsWith("_zip");
  res.setHeader(
    "Content-Disposition",
    `${download ? "attachment" : "inline"}; filename="${path.basename(abs)}"`,
  );
  fs.createReadStream(abs).pipe(res);
});

const MIME_BY_FORMAT: Record<string, string> = {
  pdf: "application/pdf",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  html: "text/html",
  html_zip: "application/zip",
  scorm_zip: "application/zip",
};

export default router;
