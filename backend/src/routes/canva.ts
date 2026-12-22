// ---------------------------------------------------------------------------
// Canva Connect — per-user OAuth consent, "Open in Canva", "Save to CMS".
// Roadmap #50.
//
// Two groups of routes live here:
//
//   /canva/*                  the user's own connection to their Canva account
//   /documents/:id/canva/*    the document actions that use it
//
// The second group is why this router must be mounted BEFORE documentsRouter in
// routes/index.ts, exactly like assetsRouter and the other /documents/:id/*
// claimants: documentsRouter's own `/:id` patterns would otherwise swallow
// these paths.
//
// ---------------------------------------------------------------------------
// GRACEFUL DEGRADATION
// ---------------------------------------------------------------------------
// This deployment has no Canva Developer app credentials, and most tenants
// never will. Every route here therefore answers 503 with a machine-readable
// code rather than failing obscurely or pretending to succeed, mirroring the
// `ai_unavailable` contract in routes/ai.ts:
//
//   503 { error: "canva_not_configured" }  — the TENANT has no Canva app.
//                                            Only an admin can fix it.
//   503 { error: "canva_not_connected" }   — this USER has not consented, or
//                                            their refresh token is spent.
//                                            Only that user can fix it.
//
// GET /canva/status answers both questions without side effects, so the UI can
// render the right call to action before the user presses anything.
// ---------------------------------------------------------------------------

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { logger } from "../lib/logger.js";
import { getUserRoleIds, canRead } from "../services/document.js";
import { getMaxUploadMb } from "../services/assetStorage.js";
import {
  attachAssetToDocument,
  attachContextFromRequest,
  AssetAttachError,
  blockedFromAttachingAsset,
  loadDocOrFail,
} from "./assets.js";
import {
  CANVA_CALLBACK_PATH,
  CanvaApiError,
  CanvaNotConfiguredError,
  CanvaNotConnectedError,
  consumeAuthorizationState,
  deleteUserConnection,
  exchangeCodeForTokens,
  getCanvaSettings,
  getUserConnection,
  getValidAccessToken,
  isCanvaReady,
  purgeExpiredOAuthStates,
  requireCanvaSettings,
  safeReturnTo,
  saveUserConnection,
  startAuthorization,
  toPublicCanvaConnection,
  toPublicCanvaSettings,
  decryptCanvaSecret,
} from "../services/canva.js";
import {
  createAutofillJob,
  createBlankDesign,
  createExportJob,
  downloadExport,
  fetchUserIdentity,
  getAssetUploadJob,
  getAutofillJob,
  getBrandTemplateDataset,
  getExportJob,
  listBrandTemplates,
  uploadAsset,
  type CanvaExportFormatType,
  type CanvaRequestContext,
} from "../services/canvaApi.js";
import {
  buildAutofillPlan,
  canvaExportFileName,
  loadDocumentContentForCanva,
  loadDocumentImageAssets,
} from "../services/canvaDocument.js";

const router: IRouter = Router();
router.use(requireUser);

/** Where the browser lands after the OAuth round trip when nothing better was
 *  requested — the profile page, which is where the Connect button lives. */
const DEFAULT_RETURN_TO = "/app/profile";

const EXPORT_FORMATS: CanvaExportFormatType[] = ["pdf", "png", "jpg", "pptx"];

// ---------------------------------------------------------------------------
// Error translation
// ---------------------------------------------------------------------------

/** Answers on `res` and returns true when `e` is a known Canva condition. */
function handledCanvaError(req: Request, res: Response, e: unknown): boolean {
  if (e instanceof CanvaNotConfiguredError) {
    res.status(503).json({ error: e.code, detail: e.message });
    return true;
  }
  if (e instanceof CanvaNotConnectedError) {
    res.status(503).json({ error: e.code, detail: e.message });
    return true;
  }
  if (e instanceof CanvaApiError) {
    req.log.warn(
      { status: e.status, canvaCode: e.canvaCode, err: e.message },
      "canva api call failed",
    );
    // A network failure (status 0) is a gateway problem, not a client error.
    // Canva's own 4xx/5xx are reported as 502 with the code intact so the UI
    // can say something specific (e.g. approval_required on an export).
    res.status(502).json({
      error: "canva_api_error",
      canva_code: e.canvaCode,
      canva_status: e.status,
      detail: e.message,
    });
    return true;
  }
  return false;
}

function wrap(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: (e?: unknown) => void): void => {
    fn(req, res).catch((e) => {
      if (handledCanvaError(req, res, e)) return;
      next(e);
    });
  };
}

/** The bearer-token context for THIS request's user. The only way a Canva call
 *  in this file gets a token, so no handler can borrow another user's. */
async function ctxFor(req: Request): Promise<CanvaRequestContext> {
  return { accessToken: await getValidAccessToken(req.tenantDb!, req.session.userId!) };
}

// ---------------------------------------------------------------------------
// GET /api/canva/status — is Canva usable, and by me?
// ---------------------------------------------------------------------------
router.get(
  "/canva/status",
  wrap(async (req, res) => {
    const settings = await getCanvaSettings(req.tenantDb!);
    const connection = isCanvaReady(settings)
      ? await getUserConnection(req.tenantDb!, req.session.userId!)
      : null;
    res.json({
      tenant: toPublicCanvaSettings(settings),
      connection: toPublicCanvaConnection(connection),
    });
  }),
);

// ---------------------------------------------------------------------------
// POST /api/canva/connect — begin the Authorization Code + PKCE flow
// ---------------------------------------------------------------------------
// Returns the URL rather than issuing a 302: the caller is a fetch() from the
// SPA, and a redirect response to an XHR would be followed by the browser
// against Canva's origin instead of navigating the top-level window.
router.post(
  "/canva/connect",
  wrap(async (req, res) => {
    // Opportunistic housekeeping — abandoned flows would otherwise accumulate.
    await purgeExpiredOAuthStates(req.tenantDb!).catch(() => 0);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const returnTo = safeReturnTo(
      typeof body.return_to === "string" ? body.return_to : null,
      DEFAULT_RETURN_TO,
    );

    const { authorizeUrl } = await startAuthorization(req.tenantDb!, req.session.userId!, {
      returnTo,
    });
    res.json({ authorize_url: authorizeUrl });
  }),
);

// ---------------------------------------------------------------------------
// GET /api/canva/callback — Canva redirects the user's BROWSER here
// ---------------------------------------------------------------------------
// This is a top-level navigation, so it answers with a redirect and never with
// JSON. It is behind requireUser: the user was signed in to this CMS when they
// started the flow and the session cookie rides along, which is also what makes
// the "does this state belong to the user making the request" check possible.
//
// The path below must stay equal to CANVA_CALLBACK_PATH in services/canva.ts,
// which is what routes/admin/canva.ts tells the admin to register on the Canva
// app. The guard at the bottom of this file makes a divergence a startup
// failure rather than a silent misconfiguration.
router.get("/canva/callback", (req, res, next) => {
  handleCallback(req, res).catch(next);
});

async function handleCallback(req: Request, res: Response): Promise<void> {
  const fail = (code: string, returnTo = DEFAULT_RETURN_TO): void => {
    res.redirect(`${returnTo}?canva_error=${encodeURIComponent(code)}`);
  };

  // Canva reports user-side refusal as an `error` query param.
  const oauthError = typeof req.query.error === "string" ? req.query.error : null;
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";

  if (!state) {
    fail(oauthError ?? "missing_state");
    return;
  }

  // Consume the state FIRST, and unconditionally — even when Canva reported an
  // error — so a state value is single-use no matter how the flow ended.
  const consumed = await consumeAuthorizationState(
    req.tenantDb!,
    state,
    req.session.userId!,
  );
  if (!consumed.ok) {
    fail(consumed.reason);
    return;
  }
  const returnTo = safeReturnTo(consumed.returnTo, DEFAULT_RETURN_TO);

  if (oauthError) {
    fail(oauthError, returnTo);
    return;
  }
  if (!code) {
    fail("missing_code", returnTo);
    return;
  }

  let settings;
  try {
    settings = await requireCanvaSettings(req.tenantDb!);
  } catch {
    fail("canva_not_configured", returnTo);
    return;
  }

  try {
    const tokens = await exchangeCodeForTokens({
      clientId: settings.client_id,
      clientSecret: decryptCanvaSecret(settings.client_secret_enc!),
      code,
      codeVerifier: consumed.codeVerifier,
      redirectUri: consumed.redirectUri,
    });

    // Best-effort identity so the profile page can name the connected account.
    const identity = await fetchUserIdentity({ accessToken: tokens.access_token });

    await saveUserConnection(req.tenantDb!, req.session.userId!, tokens, {
      canvaUserId: identity.userId,
      displayName: identity.displayName,
    });

    await writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "canva.account_connected",
      targetType: "user_canva_connections",
      targetId: req.session.userId!,
      after: {
        tenant_id: req.tenantId,
        user_id: req.session.userId,
        canva_user_id: identity.userId,
        // Scope list only — no token material of any kind reaches the audit log.
        granted_scopes: tokens.scope,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });

    res.redirect(`${returnTo}?canva_connected=1`);
  } catch (e) {
    req.log.warn({ err: (e as Error).message }, "canva oauth callback failed");
    fail(e instanceof CanvaApiError && e.canvaCode ? e.canvaCode : "token_exchange_failed", returnTo);
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/canva/connection — disconnect my Canva account
// ---------------------------------------------------------------------------
// Canva publishes no token-revocation endpoint, so this deletes the local
// tokens and says so plainly; the user revokes the app itself from their Canva
// account settings if they want the grant gone at Canva's end too.
router.delete(
  "/canva/connection",
  wrap(async (req, res) => {
    const removed = await deleteUserConnection(req.tenantDb!, req.session.userId!);
    if (removed) {
      await writeAudit(rawDb, {
        actorId: req.session.userId!,
        actorType: "user",
        action: "canva.account_disconnected",
        targetType: "user_canva_connections",
        targetId: req.session.userId!,
        before: { tenant_id: req.tenantId, user_id: req.session.userId },
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      });
    }
    res.json({
      ok: true,
      removed,
      note:
        "Canva does not publish a token revocation endpoint. The stored tokens have been " +
        "deleted here; revoke this app from your Canva account settings to end the grant at Canva.",
    });
  }),
);

// ---------------------------------------------------------------------------
// GET /api/canva/brand-templates — the templates this user can autofill
// ---------------------------------------------------------------------------
router.get(
  "/canva/brand-templates",
  wrap(async (req, res) => {
    const ctx = await ctxFor(req);
    const result = await listBrandTemplates(ctx, {
      query: typeof req.query.query === "string" ? req.query.query : undefined,
      continuation:
        typeof req.query.continuation === "string" ? req.query.continuation : undefined,
      limit: Number(req.query.limit) || 25,
    });
    res.json({
      items: result.items ?? [],
      continuation: result.continuation ?? null,
    });
  }),
);

// ---------------------------------------------------------------------------
// POST /api/documents/:id/canva/open — create a Canva design from this document
// ---------------------------------------------------------------------------
// Read access is sufficient: this creates something in the USER's Canva
// account, it does not modify the CMS document. "Save to CMS" is the write, and
// it runs the full attach ladder.
router.post(
  "/documents/:id/canva/open",
  wrap(async (req, res) => {
    const doc = await loadDocOrFail(req, res);
    if (!doc) return;

    const userId = req.session.userId!;
    const roleIds = await getUserRoleIds(req.tenantDb!, userId);
    if (!(await canRead(req.tenantDb!, roleIds, doc, userId))) {
      res.status(403).json({ error: "forbidden" });
      return;
    }

    const settings = await requireCanvaSettings(req.tenantDb!);
    const ctx = await ctxFor(req);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedTemplate =
      typeof body.brand_template_id === "string" && body.brand_template_id.trim() !== ""
        ? body.brand_template_id.trim()
        : settings.default_brand_template_id;

    const content = await loadDocumentContentForCanva(req.tenantDb!, req.tenantId!, doc.id);

    // --- no brand template: an honest blank design ------------------------
    if (!requestedTemplate) {
      const created = await createBlankDesign(ctx, {
        title: `${doc.document_number} — ${doc.title}`,
      });
      const design = created.design;
      await upsertDesignLink(req, doc.id, userId, {
        canvaDesignId: design.id,
        brandTemplateId: null,
        autofillJobId: null,
        editUrl: design.urls?.edit_url ?? "",
        viewUrl: design.urls?.view_url ?? null,
        title: design.title ?? null,
        status: "ready",
      });
      await auditCanvaOpen(req, doc.id, design.id, null);
      res.status(201).json({
        status: "ready",
        design_id: design.id,
        edit_url: design.urls?.edit_url ?? null,
        view_url: design.urls?.view_url ?? null,
        seeded: false,
        // Stated plainly rather than implied: Canva's create-design endpoint
        // accepts no text content, so an empty design really is empty.
        note:
          "No Canva Brand Template was selected, so an empty design was created. " +
          "Canva's design-creation API cannot insert text — seeding a design with this " +
          "document's claims requires a Brand Template with autofill fields.",
        filled: [],
        unmatched: [],
      });
      return;
    }

    // --- autofill against a brand template --------------------------------
    const { dataset } = await getBrandTemplateDataset(ctx, requestedTemplate);

    // Upload the document's image asset (if any) so image fields can reference
    // it by asset_id — Canva's autofill takes ids, never URLs.
    const uploaded: { canvaAssetId: string; label: string }[] = [];
    const imageFieldCount = Object.values(dataset ?? {}).filter((d) => d.type === "image").length;
    if (imageFieldCount > 0) {
      const images = await loadDocumentImageAssets(req.tenantDb!, req.tenantId!, doc.id, {
        maxAssets: imageFieldCount,
      });
      for (const img of images) {
        try {
          const id = await uploadAndAwaitAsset(ctx, img.fileName, img.bytes);
          if (id) uploaded.push({ canvaAssetId: id, label: img.fileName });
        } catch (e) {
          // A failed image upload must not sink the whole design — the text
          // content is the substantive part. The field is reported unmatched.
          logger.warn(
            { err: (e as Error).message, assetId: img.assetId },
            "canva asset upload failed; continuing without the image",
          );
        }
      }
    }

    const plan = buildAutofillPlan(dataset ?? {}, content, uploaded);

    const job = await createAutofillJob(ctx, {
      brandTemplateId: requestedTemplate,
      title: plan.title,
      data: plan.data,
    });

    const design = job.result?.design;
    const status = job.job.status === "success" && design ? "ready" : job.job.status === "failed" ? "failed" : "pending";

    await upsertDesignLink(req, doc.id, userId, {
      canvaDesignId: design?.id ?? `job:${job.job.id}`,
      brandTemplateId: requestedTemplate,
      autofillJobId: job.job.id,
      editUrl: design?.urls?.edit_url ?? "",
      viewUrl: design?.urls?.view_url ?? null,
      title: design?.title ?? plan.title,
      status,
      error: job.job.error?.message ?? null,
    });
    if (design) await auditCanvaOpen(req, doc.id, design.id, requestedTemplate);

    res.status(201).json({
      status,
      job_id: job.job.id,
      design_id: design?.id ?? null,
      edit_url: design?.urls?.edit_url ?? null,
      view_url: design?.urls?.view_url ?? null,
      seeded: true,
      brand_template_id: requestedTemplate,
      filled: plan.filled,
      unmatched: plan.unmatched,
    });
  }),
);

// ---------------------------------------------------------------------------
// GET /api/documents/:id/canva/open/:jobId — poll the autofill job
// ---------------------------------------------------------------------------
// Canva's autofill is asynchronous and offers no completion callback, so the
// client polls this until status leaves `in_progress`.
router.get(
  "/documents/:id/canva/open/:jobId",
  wrap(async (req, res) => {
    const doc = await loadDocOrFail(req, res);
    if (!doc) return;
    const userId = req.session.userId!;
    const roleIds = await getUserRoleIds(req.tenantDb!, userId);
    if (!(await canRead(req.tenantDb!, roleIds, doc, userId))) {
      res.status(403).json({ error: "forbidden" });
      return;
    }

    const jobId = String(req.params.jobId);
    // The job must be one THIS user started on THIS document. Without this an
    // arbitrary job id could be polled with this user's token.
    const link = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM document_canva_designs WHERE document_id = ? AND user_id = ? AND autofill_job_id = ?",
      [doc.id, userId, jobId],
    );
    if (!link) {
      res.status(404).json({ error: "job_not_found" });
      return;
    }

    const ctx = await ctxFor(req);
    const result = await getAutofillJob(ctx, jobId);
    const design = result.job.result?.design;
    const status =
      result.job.status === "success" && design
        ? "ready"
        : result.job.status === "failed"
          ? "failed"
          : "pending";

    if (design) {
      await req.tenantDb!.run(
        `UPDATE document_canva_designs
            SET canva_design_id = ?, edit_url = ?, view_url = ?, title = ?,
                status = ?, error = ?, updated_at = ?
          WHERE id = ?`,
        [
          design.id,
          design.urls?.edit_url ?? "",
          design.urls?.view_url ?? null,
          design.title ?? null,
          status,
          result.job.error?.message ?? null,
          new Date().toISOString(),
          link.id,
        ],
      );
      await auditCanvaOpen(req, doc.id, design.id, null);
    } else if (status === "failed") {
      await req.tenantDb!.run(
        "UPDATE document_canva_designs SET status = ?, error = ?, updated_at = ? WHERE id = ?",
        [status, result.job.error?.message ?? null, new Date().toISOString(), link.id],
      );
    }

    res.json({
      status,
      job_id: jobId,
      design_id: design?.id ?? null,
      edit_url: design?.urls?.edit_url ?? null,
      view_url: design?.urls?.view_url ?? null,
      error: result.job.error?.message ?? null,
    });
  }),
);

// ---------------------------------------------------------------------------
// GET /api/documents/:id/canva/designs — designs THIS user made from this doc
// ---------------------------------------------------------------------------
// Scoped to the requesting user, not the document: a Canva design lives in the
// account that created it, and user B could not open or export user A's design
// even if this endpoint listed it.
router.get(
  "/documents/:id/canva/designs",
  wrap(async (req, res) => {
    const doc = await loadDocOrFail(req, res);
    if (!doc) return;
    const userId = req.session.userId!;
    const roleIds = await getUserRoleIds(req.tenantDb!, userId);
    if (!(await canRead(req.tenantDb!, roleIds, doc, userId))) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    const rows = await req.tenantDb!.all(
      `SELECT id, canva_design_id, brand_template_id, autofill_job_id, edit_url, view_url,
              title, status, error, last_saved_at, created_at, updated_at
         FROM document_canva_designs
        WHERE document_id = ? AND user_id = ?
        ORDER BY id DESC`,
      [doc.id, userId],
    );
    res.json({ designs: rows });
  }),
);

// ---------------------------------------------------------------------------
// POST /api/documents/:id/canva/save — start an export of the linked design
// ---------------------------------------------------------------------------
// The FULL attach ladder runs here, not the read gate: this path ends in a new
// asset on the document.
router.post(
  "/documents/:id/canva/save",
  wrap(async (req, res) => {
    const doc = await loadDocOrFail(req, res);
    if (!doc) return;
    const userId = req.session.userId!;
    const roleIds = await getUserRoleIds(req.tenantDb!, userId);
    if (await blockedFromAttachingAsset(req, res, doc, userId, roleIds)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const format = (
      typeof body.format === "string" ? body.format.toLowerCase() : "pdf"
    ) as CanvaExportFormatType;
    if (!EXPORT_FORMATS.includes(format)) {
      res.status(400).json({ error: "invalid_format", allowed: EXPORT_FORMATS });
      return;
    }

    const designId = typeof body.design_id === "string" ? body.design_id.trim() : "";
    const link = designId
      ? await req.tenantDb!.get<{ id: number; canva_design_id: string }>(
          "SELECT id, canva_design_id FROM document_canva_designs WHERE document_id = ? AND user_id = ? AND canva_design_id = ?",
          [doc.id, userId, designId],
        )
      : await req.tenantDb!.get<{ id: number; canva_design_id: string }>(
          "SELECT id, canva_design_id FROM document_canva_designs WHERE document_id = ? AND user_id = ? AND status = 'ready' ORDER BY id DESC",
          [doc.id, userId],
        );
    if (!link) {
      res.status(404).json({ error: "no_canva_design_for_document" });
      return;
    }

    const ctx = await ctxFor(req);
    const job = await createExportJob(ctx, { designId: link.canva_design_id, format });
    res.status(202).json({
      status: job.job.status,
      job_id: job.job.id,
      design_id: link.canva_design_id,
      format,
    });
  }),
);

// ---------------------------------------------------------------------------
// GET /api/documents/:id/canva/save/:jobId — poll, then attach on success
// ---------------------------------------------------------------------------
// Canva offers no export-completion webhook (see services/canvaApi.ts's header
// and migration 079), so completion is discovered by polling. When the job is
// done this downloads the file and hands it to attachAssetToDocument — the same
// single asset-creation path the HTTP upload and the bulk ZIP import use. There
// is no third implementation here.
router.get(
  "/documents/:id/canva/save/:jobId",
  wrap(async (req, res) => {
    const doc = await loadDocOrFail(req, res);
    if (!doc) return;
    const userId = req.session.userId!;
    const roleIds = await getUserRoleIds(req.tenantDb!, userId);
    if (await blockedFromAttachingAsset(req, res, doc, userId, roleIds)) return;

    const jobId = String(req.params.jobId);
    const format = (
      typeof req.query.format === "string" ? req.query.format.toLowerCase() : "pdf"
    ) as CanvaExportFormatType;
    if (!EXPORT_FORMATS.includes(format)) {
      res.status(400).json({ error: "invalid_format", allowed: EXPORT_FORMATS });
      return;
    }
    // Which design this export came from, so last_saved_at is stamped on that
    // one rather than on every design this user has made from the document.
    const designId = typeof req.query.design_id === "string" ? req.query.design_id.trim() : "";

    const ctx = await ctxFor(req);
    const result = await getExportJob(ctx, jobId);

    if (result.job.status === "in_progress") {
      res.json({ status: "in_progress", job_id: jobId });
      return;
    }
    if (result.job.status === "failed" || !result.job.urls?.length) {
      res.status(502).json({
        status: "failed",
        job_id: jobId,
        // Canva's documented export failures — license_required (premium
        // elements unpaid) and approval_required (the design awaits a Canva
        // reviewer) — are user-actionable, so the code is passed through.
        canva_code: result.job.error?.code ?? null,
        detail: result.job.error?.message ?? "canva_export_failed",
      });
      return;
    }

    // Canva returns one URL per exported page for image formats; a multi-page
    // PNG/JPG export is therefore several files. Only the first is attached,
    // because this schema allows one asset per document — and that is stated in
    // the response rather than silently dropping the rest.
    const urls = result.job.urls;

    // The tenant's own upload ceiling governs a file arriving from Canva just
    // as it governs one a user picks from disk. Without this, the size policy
    // an admin set would be bypassable by routing the file through Canva — and
    // the bytes are buffered in memory here exactly as multer buffers an
    // ordinary upload.
    const maxMb = await getMaxUploadMb(req.tenantDb!);
    let bytes: Buffer;
    try {
      bytes = await downloadExport(urls[0]!, { maxBytes: maxMb * 1024 * 1024 });
    } catch (e) {
      if (e instanceof CanvaApiError && e.canvaCode === "file_too_big") {
        res.status(413).json({
          error: "file_too_large",
          message: `The Canva export is larger than this organisation's ${maxMb} MB upload limit.`,
          max_upload_mb: maxMb,
        });
        return;
      }
      throw e;
    }
    const fileName = canvaExportFileName(doc.document_number, format);

    try {
      const attached = await attachAssetToDocument(
        attachContextFromRequest(req, userId, roleIds),
        doc,
        { buffer: bytes, originalname: fileName, size: bytes.byteLength },
      );

      const savedAt = new Date().toISOString();
      if (designId) {
        await req.tenantDb!.run(
          "UPDATE document_canva_designs SET last_saved_at = ?, updated_at = ? WHERE document_id = ? AND user_id = ? AND canva_design_id = ?",
          [savedAt, savedAt, doc.id, userId, designId],
        );
      } else {
        await req.tenantDb!.run(
          "UPDATE document_canva_designs SET last_saved_at = ?, updated_at = ? WHERE document_id = ? AND user_id = ? AND status = 'ready'",
          [savedAt, savedAt, doc.id, userId],
        );
      }

      await writeAudit(rawDb, {
        actorId: userId,
        actorType: "user",
        action: "canva.design_saved_to_cms",
        targetType: "asset",
        targetId: attached.asset.id,
        after: {
          tenant_id: req.tenantId,
          document_id: doc.id,
          document_number: doc.document_number,
          canva_export_job_id: jobId,
          format,
          file_name: fileName,
          file_size: bytes.byteLength,
        },
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      });

      res.status(201).json({
        status: "success",
        job_id: jobId,
        asset: attached.asset,
        duplicateWarnings: attached.duplicateWarnings,
        similarityWarnings: attached.similarityWarnings,
        pages_exported: urls.length,
        pages_attached: 1,
        ...(urls.length > 1
          ? {
              note:
                `Canva produced ${urls.length} files for this export (one per page). This CMS ` +
                `stores one file per document, so only the first was attached — export as PDF to ` +
                `keep every page in a single file.`,
            }
          : {}),
      });
    } catch (e) {
      if (e instanceof AssetAttachError) {
        // Passed through unchanged — including 409 one_asset_limit, which is
        // the state a document that already has a file is in. The UI explains
        // that the existing file must be removed first; inventing a second
        // asset-creation path to work around it would be the wrong fix.
        res.status(e.status).json(e.body);
        return;
      }
      throw e;
    }
  }),
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Poll an asset-upload job to completion.
 *
 * Bounded, and short: this runs inside a request the user is waiting on, and a
 * Canva-side stall must surface as "the image could not be placed" rather than
 * as a hung request. Returns null on timeout, which the caller treats as
 * "no image for this field".
 */
async function uploadAndAwaitAsset(
  ctx: CanvaRequestContext,
  fileName: string,
  bytes: Buffer,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<string | null> {
  const attempts = opts.attempts ?? 10;
  const delayMs = opts.delayMs ?? 500;

  const started = await uploadAsset(ctx, { name: fileName, bytes });
  if (started.job.status === "success" && started.job.asset?.id) return started.job.asset.id;
  if (started.job.status === "failed") return null;

  for (let i = 0; i < attempts; i += 1) {
    await new Promise((r) => setTimeout(r, delayMs));
    const job = await getAssetUploadJob(ctx, started.job.id);
    if (job.job.status === "success") return job.job.asset?.id ?? null;
    if (job.job.status === "failed") return null;
  }
  return null;
}

async function upsertDesignLink(
  req: Request,
  documentId: number,
  userId: number,
  d: {
    canvaDesignId: string;
    brandTemplateId: string | null;
    autofillJobId: string | null;
    editUrl: string;
    viewUrl: string | null;
    title: string | null;
    status: "pending" | "ready" | "failed";
    error?: string | null;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const existing = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM document_canva_designs WHERE document_id = ? AND user_id = ? AND canva_design_id = ?",
    [documentId, userId, d.canvaDesignId],
  );
  if (existing) {
    await req.tenantDb!.run(
      `UPDATE document_canva_designs
          SET brand_template_id = ?, autofill_job_id = ?, edit_url = ?, view_url = ?,
              title = ?, status = ?, error = ?, updated_at = ?
        WHERE id = ?`,
      [
        d.brandTemplateId,
        d.autofillJobId,
        d.editUrl,
        d.viewUrl,
        d.title,
        d.status,
        d.error ?? null,
        now,
        existing.id,
      ],
    );
    return;
  }
  await req.tenantDb!.run(
    `INSERT INTO document_canva_designs
       (document_id, user_id, canva_design_id, brand_template_id, autofill_job_id,
        edit_url, view_url, title, status, error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      documentId,
      userId,
      d.canvaDesignId,
      d.brandTemplateId,
      d.autofillJobId,
      d.editUrl,
      d.viewUrl,
      d.title,
      d.status,
      d.error ?? null,
      now,
    ],
  );
}

async function auditCanvaOpen(
  req: Request,
  documentId: number,
  canvaDesignId: string,
  brandTemplateId: string | null,
): Promise<void> {
  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "canva.design_created",
    targetType: "document",
    targetId: documentId,
    after: {
      tenant_id: req.tenantId,
      document_id: documentId,
      canva_design_id: canvaDesignId,
      brand_template_id: brandTemplateId,
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);
}

/**
 * The callback route above is declared as "/canva/callback" on a router mounted
 * at the API root, so the served path is API_PREFIX + "/canva/callback". That
 * has to equal CANVA_CALLBACK_PATH, which is the value an admin is told to
 * register on the Canva app — and Canva rejects a redirect_uri that does not
 * match a registered one exactly.
 *
 * Checked at module load so a rename of either half fails loudly here instead
 * of producing a working CMS whose Canva consent always ends in an error on
 * Canva's own domain, where nothing in this codebase can explain it.
 */
if (CANVA_CALLBACK_PATH !== "/api/canva/callback") {
  throw new Error(
    `canva: CANVA_CALLBACK_PATH (${CANVA_CALLBACK_PATH}) no longer matches the route ` +
      `declared in routes/canva.ts ("/canva/callback" under the /api mount). ` +
      `Update both, and re-register the redirect URL on every tenant's Canva app.`,
  );
}

export default router;
