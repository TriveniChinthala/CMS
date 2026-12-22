// CMS-221c/d — Tenant Admin Distribution workspace.
// GET  /api/distribution/crm
// GET  /api/distribution/documents
// GET  /api/distribution/documents/:id
// POST /api/distribution/documents/:id/preview-url
// POST /api/distribution/documents/:id/send

import { logger } from "../lib/logger.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index";
import type { TenantDb } from "../db/pg/tenantDb";
import { requireUser } from "../middleware/auth";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin";
import { writeAudit } from "../services/audit";
import {
  crmFunctionsForTenant,
  getCrmOAuthSettings,
} from "../services/crmOAuth";
import {
  ALLOWED_TRAINING_TYPES,
  EMAIL_TEMPLATE_CLM_BLOCKED_MESSAGE,
  isAllowedTrainingType,
  isDocumentEligible,
  isEmailTemplateDocument,
  loadDistributionDocument,
  payloadProfileFromApiUrl,
  previewDistributionUrl,
  resolveCmsPushBrandName,
  sendDocumentForDistribution,
} from "../services/crmDistribution";
import {
  DISTRIBUTION_ELIGIBILITY_SQL,
  getCrmReadiness,
  getLastSuccessfulSend,
  listSendHistory,
  parseJsonArray,
  pickDistributionAsset,
  statusFromLastAttempt,
  toPublicDistributionAsset,
  type DistributionStatus,
} from "../services/distribution";
import {
  getS3Settings,
  getTenantStorageProvider,
  isS3ConfigComplete,
} from "../services/storageConfig";

const router: IRouter = Router();
router.use(requireUser);
router.use(requireTenantAdmin);

const LIST_FROM = `
  FROM documents d
  JOIN stages s ON s.id = d.current_stage_id
  LEFT JOIN document_states ds ON ds.id = s.document_state_id
`;

function parseStatusFilter(raw: unknown): DistributionStatus | "all" {
  if (raw === "not_sent" || raw === "sent" || raw === "failed") return raw;
  return "all";
}

function parseId(raw: string | string[] | undefined): number | null {
  const s = Array.isArray(raw) ? raw[0] : raw;
  const id = Number(s);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

const CRM_NOT_CONNECTED_MESSAGE =
  "Content is not allowed for distribution while CRM is not connected.";

function publicCrm(crm: Awaited<ReturnType<typeof getCrmReadiness>>) {
  const connected = crm.ready;
  return {
    connected,
    email_connected: crm.email_connected,
    global_connected: crm.global_connected,
    label: connected ? "connected" : "not_connected" as const,
    ready: crm.ready,
    configured: crm.configured,
    complete: crm.complete,
    enabled: crm.enabled,
    connection_status: crm.connection_status,
    api_url: crm.api_url,
    payload_profile: payloadProfileFromApiUrl(crm.api_url),
  };
}

function salesforceNotConnectedBody(crm: ReturnType<typeof publicCrm>) {
  return {
    error: "SALESFORCE_NOT_CONNECTED",
    message: CRM_NOT_CONNECTED_MESSAGE,
    crm,
  };
}

// The platform admin can switch CRM distribution off for a tenant: everything but the
// status read (which the UI uses to learn it is off) then answers 404.
router.use(async (req: Request, res: Response, next) => {
  if (req.path === "/crm") return next();
  if (!crmFunctionsForTenant(await getCrmOAuthSettings(req.tenantDb!)).distribution) {
    res.status(404).json({ error: "crm_distribution_disabled" });
    return;
  }
  next();
});

router.get("/crm", async (req: Request, res: Response) => {
  const functions = crmFunctionsForTenant(await getCrmOAuthSettings(req.tenantDb!));
  // Nothing switched on: the only thing to say is "not connected" (no URL, no settings).
  if (!functions.distribution && !functions.email_template) {
    res.json({ connected: false, email_connected: false, global_connected: false, label: "not_connected", ready: false, configured: false, complete: false, enabled: false });
    return;
  }
  const crm = await getCrmReadiness(req.tenantDb!);
  res.json(publicCrm(crm));
});

router.get("/documents", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const crm = await getCrmReadiness(tdb);
  const publicStatus = publicCrm(crm);
  if (!publicStatus.connected) {
    res.json({ documents: [], crm: publicStatus });
    return;
  }

  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const statusFilter = parseStatusFilter(req.query.status);

  const where = [DISTRIBUTION_ELIGIBILITY_SQL];
  const params: unknown[] = [];
  if (q) {
    where.push("(LOWER(d.document_number) LIKE LOWER(?) OR LOWER(d.title) LIKE LOWER(?))");
    params.push(`%${q}%`, `%${q}%`);
  }

  const rows = await tdb.all<{
    id: number;
    document_number: string;
    title: string;
    content_type: string;
    approved_at: string;
    expires_at: string | null;
    is_training: number | null;
    training_type: string | null;
    current_stage_name: string;
    document_type_label: string | null;
    brand_name: string | null;
    product_id: number | null;
    product_name: string | null;
    approval_code: string | null;
    last_status: string | null;
    last_sent_at: string | null;
    last_success_is_training: number | null;
    last_success_training_type: string | null;
  }>(
    `SELECT d.id, d.document_number, d.title, d.content_type, d.approved_at, d.expires_at,
            d.is_training, d.training_type,
            s.name AS current_stage_name,
            ct.type_label AS document_type_label,
            b.name AS brand_name,
            d.product_id AS product_id,
            (SELECT p.name FROM products p WHERE p.id = d.product_id) AS product_name,
            (SELECT ac.code FROM approval_codes ac
              WHERE ac.document_id = d.id
              ORDER BY ac.issued_at DESC, ac.id DESC LIMIT 1) AS approval_code,
            (SELECT l.status FROM crm_distribution_log l
              WHERE l.document_id = d.id
              ORDER BY l.initiated_at DESC, l.id DESC LIMIT 1) AS last_status,
            (SELECT l.initiated_at FROM crm_distribution_log l
              WHERE l.document_id = d.id
              ORDER BY l.initiated_at DESC, l.id DESC LIMIT 1) AS last_sent_at,
            (SELECT l.is_training FROM crm_distribution_log l
              WHERE l.document_id = d.id AND l.status = 'success'
              ORDER BY l.initiated_at DESC, l.id DESC LIMIT 1) AS last_success_is_training,
            (SELECT l.training_type FROM crm_distribution_log l
              WHERE l.document_id = d.id AND l.status = 'success'
              ORDER BY l.initiated_at DESC, l.id DESC LIMIT 1) AS last_success_training_type
     ${LIST_FROM}
     LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
     LEFT JOIN brands b ON b.id = d.brand_id
     WHERE ${where.join(" AND ")}
     ORDER BY d.approved_at DESC, d.id DESC`,
    params,
  );

  let documents = rows.map((r) => {
    const isTraining = r.last_success_is_training != null
      ? r.last_success_is_training === 1
      : r.is_training === 1;
    const trainingType = r.last_success_is_training != null
      ? r.last_success_training_type
      : r.training_type;

    return {
      id: r.id,
      document_number: r.document_number,
      title: r.title,
      content_type: r.content_type,
      document_type_label: r.document_type_label,
      brand_name: r.brand_name,
      product_id: r.product_id,
      product_name: r.product_name,
      approval_code: r.approval_code,
      approved_at: r.approved_at,
      expires_at: r.expires_at,
      current_stage_name: r.current_stage_name,
      distribution_status: statusFromLastAttempt(r.last_status),
      last_sent_at: r.last_sent_at,
      is_training: isTraining,
      training_type: isTraining ? trainingType : null,
    };
  });

  if (statusFilter !== "all") {
    documents = documents.filter((d) => d.distribution_status === statusFilter);
  }

  res.json({
    documents,
    crm: publicStatus,
  });
});

async function sendBlockersFor(
  tdb: TenantDb,
  crm: Awaited<ReturnType<typeof getCrmReadiness>>,
  asset: Awaited<ReturnType<typeof pickDistributionAsset>>,
): Promise<string[]> {
  const blockers: string[] = [];
  if (!crm.ready) {
    blockers.push("CRM is not connected.");
  }
  if (!asset) {
    blockers.push("No asset is attached to this document.");
  } else if (asset.storage_provider !== "s3") {
    const tenantOnS3 =
      (await getTenantStorageProvider(tdb)) === "s3" &&
      isS3ConfigComplete(await getS3Settings(tdb));
    blockers.push(
      tenantOnS3
        ? "This file was uploaded to local disk before S3 was enabled. Copy existing files to S3 from Admin Console → Settings, or upload a new version. CRM send requires a public S3 document URL."
        : "CRM send requires the distribution asset on S3.",
    );
  }
  return blockers;
}

router.get("/documents/:id", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_document_id" });
    return;
  }

  const crm = await getCrmReadiness(tdb);
  const crmStatus = publicCrm(crm);
  if (!crmStatus.connected) {
    res.status(403).json(salesforceNotConnectedBody(crmStatus));
    return;
  }

  const row = await loadDistributionDocument(tdb, id);
  if (!row) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  if (isEmailTemplateDocument(row)) {
    res.status(400).json({
      error: "EMAIL_TEMPLATE_USE_CRM_EMAIL",
      message: EMAIL_TEMPLATE_CLM_BLOCKED_MESSAGE,
    });
    return;
  }
  if (!isDocumentEligible(row)) {
    res.status(400).json({
      error: "DOCUMENT_NOT_ELIGIBLE",
      message: "Only approved documents can be distributed.",
    });
    return;
  }

  const countryCodes = parseJsonArray<string>(row.countries_json);
  const langSlugs = parseJsonArray<string>(row.languages_json);
  const [asset, history, lastSuccess, lastAttempt] = await Promise.all([
    pickDistributionAsset(tdb, id),
    listSendHistory(tdb, id),
    getLastSuccessfulSend(tdb, id, row.current_version_id),
    tdb.get<{ status: string | null; initiated_at: string | null }>(
      `SELECT status, initiated_at FROM crm_distribution_log
        WHERE document_id = ?
        ORDER BY initiated_at DESC, id DESC LIMIT 1`,
      [id],
    ),
  ]);

  const isTraining = lastSuccess != null
    ? lastSuccess.is_training
    : Boolean(row.is_training);
  const trainingType = lastSuccess != null
    ? lastSuccess.training_type
    : (row.training_type ?? null);

  res.json({
    document: {
      id: row.id,
      document_number: row.document_number,
      title: row.title,
      content_type: row.content_type,
      document_type_label: row.document_type_label,
      brand: resolveCmsPushBrandName(row.brand_name, row.sku_brand_name),
      countries: countryCodes,
      languages: langSlugs,
      approval_code: row.approval_code,
      approved_at: row.approved_at,
      expires_at: row.expires_at,
      current_stage: row.current_stage_name,
      is_training: isTraining,
      training_type: isTraining ? trainingType : null,
      current_version_id: row.current_version_id,
    },
    asset: asset ? toPublicDistributionAsset(asset) : null,
    distribution_status: statusFromLastAttempt(lastAttempt?.status),
    last_sent_at: lastAttempt?.initiated_at ?? null,
    already_distributed: Boolean(lastSuccess),
    salesforce_id: lastSuccess?.salesforce_id ?? null,
    last_send: lastSuccess,
    history,
    crm: publicCrm(crm),
    send_blockers: await sendBlockersFor(tdb, crm, asset),
  });
});

router.post("/documents/:id/preview-url", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_document_id" });
    return;
  }
  const crm = await getCrmReadiness(req.tenantDb!);
  const crmStatus = publicCrm(crm);
  if (!crmStatus.connected) {
    res.status(403).json(salesforceNotConnectedBody(crmStatus));
    return;
  }
  const result = await previewDistributionUrl(req.tenantId!, req.tenantDb!, id);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, ...(result.message ? { message: result.message } : {}) });
    return;
  }
  res.json({
    url: result.url,
    asset_id: result.asset_id,
    kind: result.kind,
    expires_at: null,
    expires_in: null,
  });
});

router.post("/documents/:id/send", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "invalid_document_id" });
    return;
  }
  const tdb = req.tenantDb!;
  const row = await loadDistributionDocument(tdb, id);
  if (!row) {
    res.status(404).json({ error: "not_found" });
    return;
  }

  const body = (req.body ?? {}) as {
    confirm?: unknown;
    isTraining?: unknown;
    trainingType?: unknown;
  };
  const isTraining =
    body.isTraining === true ||
    body.isTraining === "true" ||
    body.isTraining === 1;

  let validatedTrainingType: string | null = null;
  if (isTraining) {
    const rawType = typeof body.trainingType === "string" ? body.trainingType.trim() : "";
    if (!rawType || !isAllowedTrainingType(rawType)) {
      res.status(400).json({
        error: "INVALID_TRAINING_TYPE",
        message: `Training Type is required when Training is enabled and must be one of: ${ALLOWED_TRAINING_TYPES.join(", ")}`,
      });
      return;
    }
    validatedTrainingType = rawType;
  }

  const crm = await getCrmOAuthSettings(tdb);
  const result = await sendDocumentForDistribution({
    tenantId: req.tenantId!,
    tdb,
    documentId: id,
    userId: req.session.userId!,
    confirm: body.confirm === true,
    isTraining,
    trainingType: validatedTrainingType,
    countries: parseJsonArray<string>(row.countries_json),
    languages: parseJsonArray<string>(row.languages_json),
    document: row,
    crm,
  });

  if (!result.ok) {
    res.status(result.http).json({
      error: result.error,
      requires_confirmation: result.requires_confirmation ?? false,
      last_sent_at: result.last_sent_at ?? null,
      salesforce_id: result.salesforce_id ?? null,
      message: result.message ?? null,
    });
    return;
  }

  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    tenantId: req.tenantId,
    action: result.status === "success" ? "crm_distribution.sent" : "crm_distribution.send_failed",
    targetType: "document",
    targetId: id,
    after: {
      tenant_id: req.tenantId,
      document_id: id,
      status: result.status,
      http_status: result.http_status,
      salesforce_id: result.salesforce_id,
      is_resend: result.is_resend,
      is_training: isTraining,
      training_type: validatedTrainingType,
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    result: result.status === "success" ? "success" : "failed",
    errorMessage: result.error,
  });

  // The Publishing dashboards and calendar: a document now in the CRM is live on the CLM channel.
  if (result.status === "success") {
    const { syncCrmClmPublications } = await import("../services/crmEmailPublication.js");
    await syncCrmClmPublications(req.tenantDb!, { documentId: id, actorId: req.session.userId! })
      .catch((err) => logger.warn({ err, documentId: id }, "could not record the CLM publication"));
  }

  res.json({
    status: result.status,
    http_status: result.http_status,
    salesforce_id: result.salesforce_id,
    error: result.error,
    is_resend: result.is_resend,
    warning: result.warning ?? null,
    is_training: result.status === "success" ? isTraining : undefined,
    training_type: result.status === "success" ? validatedTrainingType : undefined,
  });
});

export default router;
